// ──────────────────────────────────────────────
// REagent and Noodle: the writer reads the feed and acts as the characters of the chat.
//
// Reading is immediate. Posts, replies and likes are queued while the reply is written and go out
// when it is saved, so a reply that fails or is stopped posts nothing. What went out is recorded on
// the reply (`extra.reagentNoodle`); regenerating the reply takes it back, so a reroll does not
// leave a second post beside the first. The user's persona never acts through these tools.
// ──────────────────────────────────────────────

import {
  extractNoodleMentionHandles,
  type NoodleAccount,
  type NoodleInteraction,
  type NoodlePost,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { createNoodleStorage } from "../storage/noodle.storage.js";

export type ReagentNoodleAction =
  | { kind: "post"; accountId: string; content: string; quotePostId?: string }
  | { kind: "reply"; accountId: string; postId: string; content: string; parentInteractionId?: string }
  | { kind: "like"; accountId: string; postId: string };

/** What a saved reply put on Noodle, so the reply can take it back. */
export interface ReagentNoodleRef {
  kind: "post" | "interaction";
  id: string;
  postId?: string;
}

/** Most of each a single reply may do; a character who answers everything is not someone who posts. */
export const REAGENT_NOODLE_LIMITS = { post: 2, reply: 4, like: 6 } as const;

const FEED_DEFAULT = 12;
const FEED_MAX = 30;
const SNIPPET = 400;

const accountLabel = (account: Pick<NoodleAccount, "displayName" | "handle">) =>
  `${account.displayName} (@${account.handle})`;

function age(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes} min ago`;
  if (minutes < 60 * 48) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** The account a character acts as: theirs, and only when the user invited them to Noodle. */
export async function noodleAccountOf(db: DB, character: { id: string; name: string }): Promise<NoodleAccount> {
  const account = await createNoodleStorage(db).getAccountByEntity("character", character.id);
  if (!account?.invited)
    throw new Error(
      `${character.name} has no Noodle account. They can only use Noodle once the user has invited them there.`,
    );
  return account;
}

async function describePost(
  noodle: ReturnType<typeof createNoodleStorage>,
  post: NoodlePost,
  accounts: Map<string, NoodleAccount>,
  interactions: NoodleInteraction[],
  full: boolean,
): Promise<string> {
  const author = accounts.get(post.authorAccountId);
  const label = author ? accountLabel(author) : (post.authorSnapshot?.displayName ?? "someone");
  const mine = interactions.filter((entry) => entry.postId === post.id);
  const likes = mine.filter((entry) => entry.type === "like").length;
  const reposts = mine.filter((entry) => entry.type === "repost").length;
  const replies = mine.filter((entry) => entry.type === "reply").length;
  const quoted = post.quotePostId ? await noodle.getPostById(post.quotePostId) : null;
  const text = full ? post.content : clip(post.content.replace(/\s+/g, " "), SNIPPET);
  const flags = [
    post.imageUrl ? "has a picture" : "",
    quoted ? `quotes @${accounts.get(quoted.authorAccountId)?.handle ?? "someone"}: ${clip(quoted.content, 120)}` : "",
    `${likes} likes`,
    reposts ? `${reposts} reposts` : "",
    `${replies} replies`,
  ].filter(Boolean);
  return `[${post.id}] ${label}, ${age(post.createdAt)}: ${text}\n    (${flags.join(", ")})`;
}

/** Reading side: the feed and one post with its replies. Never changes anything. */
export function createReagentNoodleReader(db: DB) {
  const noodle = createNoodleStorage(db);
  const accountMap = async () => new Map((await noodle.listAccounts()).map((account) => [account.id, account]));
  return {
    async feed(args: { limit?: number; author?: string }): Promise<string> {
      const limit = Math.min(FEED_MAX, Math.max(1, Math.floor(args.limit ?? FEED_DEFAULT)));
      const accounts = await accountMap();
      const wanted = args.author?.trim().toLowerCase().replace(/^@/, "");
      const posts = (await noodle.listPosts({ limit: wanted ? 300 : limit }))
        .filter((post) => {
          if (!wanted) return true;
          const author = accounts.get(post.authorAccountId);
          return !!author && (author.handle.toLowerCase() === wanted || author.displayName.toLowerCase() === wanted);
        })
        .slice(0, limit);
      if (posts.length === 0) return wanted ? `No posts by ${args.author} on Noodle.` : "Nothing on Noodle yet.";
      const interactions = await noodle.listInteractions(posts.map((post) => post.id));
      const lines: string[] = [];
      for (const post of posts) lines.push(await describePost(noodle, post, accounts, interactions, false));
      return `Newest first. read_noodle_post shows a post in full with its replies.\n${lines.join("\n")}`;
    },

    async read(postId: string): Promise<string> {
      const post = await noodle.getPostById(postId.trim());
      if (!post) throw new Error("No Noodle post with that id. noodle_feed lists them.");
      const accounts = await accountMap();
      const interactions = await noodle.listInteractions([post.id]);
      const head = await describePost(noodle, post, accounts, interactions, true);
      const poll = post.metadata.poll as { question?: string; options?: Array<{ label?: string }> } | undefined;
      const pollLine = poll?.question
        ? `\nPoll: ${poll.question} — ${(poll.options ?? []).map((option) => option.label).join(" / ")}`
        : "";
      const replies = interactions.filter((entry) => entry.type === "reply");
      const thread = replies.map((entry) => {
        const actor = accounts.get(entry.actorAccountId);
        const label = actor ? accountLabel(actor) : (entry.actorSnapshot?.displayName ?? "someone");
        const to = entry.parentInteractionId ? ` (in reply to ${entry.parentInteractionId})` : "";
        return `  [${entry.id}] ${label}${to}, ${age(entry.createdAt)}: ${clip(entry.content ?? "(picture)", SNIPPET)}`;
      });
      return `${head}${pollLine}\n${thread.length ? `Replies:\n${thread.join("\n")}` : "No replies yet."}`;
    },

    /** Checks a queued action could still go out as written; returns why not, or null. */
    async checkTarget(postId: string, parentInteractionId?: string): Promise<string | null> {
      const post = await noodle.getPostById(postId.trim());
      if (!post) return "No Noodle post with that id. noodle_feed lists them.";
      if (parentInteractionId) {
        const parent = await noodle.getInteractionById(parentInteractionId.trim());
        if (!parent || parent.postId !== post.id || parent.type !== "reply")
          return "That comment is not a reply on this post. read_noodle_post lists them.";
      }
      return null;
    },

    async alreadyLiked(accountId: string, postId: string): Promise<boolean> {
      return (await noodle.listInteractions([postId])).some(
        (entry) => entry.type === "like" && entry.actorAccountId === accountId,
      );
    },
  };
}

/** Puts the queued actions on Noodle, digests included so chats and the Living World see them. */
export async function applyReagentNoodleActions(db: DB, actions: ReagentNoodleAction[]): Promise<ReagentNoodleRef[]> {
  const noodle = createNoodleStorage(db);
  const refs: ReagentNoodleRef[] = [];
  for (const action of actions) {
    try {
      const account = await noodle.getAccountById(action.accountId);
      if (!account) continue;
      const label = accountLabel(account);
      if (action.kind === "post") {
        const mentioned = (await noodle.listAccounts()).filter(
          (candidate) =>
            candidate.kind === "character" &&
            extractNoodleMentionHandles(action.content).includes(candidate.handle.toLowerCase()),
        );
        const post = await noodle.createPost({
          authorAccountId: account.id,
          content: action.content,
          quotePostId: action.quotePostId ?? null,
          source: "manual",
          metadata: {
            mentionedAccountIds: mentioned.map((entry) => entry.id),
            mentionedEntityIds: mentioned.map((entry) => entry.entityId),
          },
        });
        if (!post) continue;
        const digest = await noodle.createDigest({
          accountIds: [account.id, ...mentioned.map((entry) => entry.id)],
          content: `${label} posted on Noodle: ${post.content}`,
          sourcePostId: post.id,
        });
        await noodle.updatePostMedia(post.id, { metadata: { activityDigestId: digest.id } });
        refs.push({ kind: "post", id: post.id });
        continue;
      }
      const post = await noodle.getPostById(action.postId);
      if (!post) continue;
      const interaction = await noodle.createInteraction(post.id, {
        actorAccountId: account.id,
        type: action.kind,
        content: action.kind === "reply" ? action.content : null,
        imageUrl: null,
        parentInteractionId: action.kind === "reply" ? (action.parentInteractionId ?? null) : null,
      });
      if (!interaction) continue;
      if (action.kind === "reply") {
        const parent = interaction.parentInteractionId
          ? await noodle.getInteractionById(interaction.parentInteractionId)
          : null;
        await noodle.createDigest({
          accountIds: Array.from(
            new Set([account.id, post.authorAccountId, parent?.actorAccountId].filter(Boolean) as string[]),
          ),
          content: `${label} replied on a Noodle post: ${interaction.content ?? post.content}`,
          sourcePostId: post.id,
          sourceInteractionId: interaction.id,
        });
      }
      refs.push({ kind: "interaction", id: interaction.id, postId: post.id });
    } catch (error) {
      logger.warn(error, "[reagent] A Noodle %s could not go out", action.kind);
    }
  }
  return refs;
}

/** Takes back what a reply put on Noodle, for a reply that is being regenerated. */
export async function retractReagentNoodle(db: DB, refs: unknown): Promise<void> {
  if (!Array.isArray(refs)) return;
  const noodle = createNoodleStorage(db);
  // Interactions first: a post's own deletion takes its replies with it, and the rest are loose ones.
  const list = refs.filter(
    (ref): ref is ReagentNoodleRef =>
      !!ref && typeof ref === "object" && typeof (ref as ReagentNoodleRef).id === "string",
  );
  for (const ref of list.filter((entry) => entry.kind === "interaction")) {
    await noodle.deleteInteractionById(ref.id).catch((error) => logger.warn(error, "[reagent] Noodle retract failed"));
  }
  for (const ref of list.filter((entry) => entry.kind === "post")) {
    await noodle.deletePost(ref.id).catch((error) => logger.warn(error, "[reagent] Noodle retract failed"));
  }
}
