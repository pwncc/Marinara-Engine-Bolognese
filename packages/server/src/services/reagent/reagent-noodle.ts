// ──────────────────────────────────────────────
// REagent and Noodle: the writer reads the feed and acts as the characters of the chat.
//
// Reading is immediate. Posts, replies and likes are queued while the reply is written and go out
// when it is saved, so a reply that fails or is stopped posts nothing. What went out is recorded on
// the reply (`extra.reagentNoodle`); regenerating the reply takes back what can be taken back (posts,
// comments, likes, reposts, votes and follows), so a reroll does not leave a second post beside the
// first. Edits, deletions and profile changes are not undone. The user's persona never acts through
// these tools. Noodle has no video, so pictures are the only media.
// ──────────────────────────────────────────────

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
  createNoodlePoll,
  extractNoodleMentionHandles,
  readNoodlePollFromMetadata,
  type NoodleAccount,
  type NoodleInteraction,
  type NoodlePost,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { saveImageToDisk } from "../image/image-generation.js";
import { createCharacterGalleryStorage } from "../storage/character-gallery.storage.js";
import { createNoodleStorage } from "../storage/noodle.storage.js";

export type ReagentNoodleAction =
  | {
      kind: "post";
      accountId: string;
      content: string;
      quotePostId?: string;
      poll?: { question: string; options: string[] };
      /** Absolute path of a picture to attach. */
      imagePath?: string;
    }
  | {
      kind: "reply";
      accountId: string;
      postId: string;
      content: string;
      parentInteractionId?: string;
      imagePath?: string;
    }
  | { kind: "like" | "repost"; accountId: string; postId: string }
  | { kind: "vote"; accountId: string; postId: string; optionId: string }
  | { kind: "follow"; accountId: string; targetAccountId: string; followed: boolean }
  | { kind: "edit"; accountId: string; postId?: string; interactionId?: string; content: string }
  | { kind: "delete"; accountId: string; postId?: string; interactionId?: string }
  | { kind: "unlike" | "unrepost"; accountId: string; postId: string }
  | { kind: "profile"; accountId: string; bio?: string; location?: string };

/** What a saved reply put on Noodle, so the reply can take it back. */
export interface ReagentNoodleRef {
  kind: "post" | "interaction" | "follow";
  id: string;
  postId?: string;
  /** A follow: who was followed. */
  targetId?: string;
}

/** Most of each a single reply may do; a character who answers everything is not someone who posts. */
export const REAGENT_NOODLE_LIMITS = {
  post: 2,
  reply: 4,
  like: 6,
  repost: 2,
  vote: 2,
  follow: 3,
  change: 4,
} as const;
export type ReagentNoodleLimit = keyof typeof REAGENT_NOODLE_LIMITS;
/** Which allowance an action spends. */
export const noodleLimitOf = (kind: ReagentNoodleAction["kind"]): ReagentNoodleLimit =>
  kind === "post" || kind === "reply" || kind === "like" || kind === "repost" || kind === "vote" || kind === "follow"
    ? kind
    : "change";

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

    /** Someone on Noodle by @handle or display name: characters, the user's persona and everyone else. */
    async findAccount(who: string): Promise<NoodleAccount | null> {
      const wanted = who.trim().toLowerCase().replace(/^@/, "");
      if (!wanted) return null;
      const accounts = await noodle.listAccounts();
      return (
        accounts.find((account) => account.handle.toLowerCase() === wanted) ??
        accounts.find((account) => account.displayName.toLowerCase() === wanted) ??
        null
      );
    },

    /** A profile page: bio, where they are, who follows whom, and their latest posts. */
    async profile(account: NoodleAccount): Promise<string> {
      const accounts = await noodle.listAccounts();
      const following = account.settings.social.followingAccountIds ?? [];
      const followers = accounts.filter((other) =>
        (other.settings.social.followingAccountIds ?? []).includes(account.id),
      );
      const names = new Map(accounts.map((other) => [other.id, other.displayName]));
      const posts = (await noodle.listPosts({ limit: 300 }))
        .filter((post) => post.authorAccountId === account.id)
        .slice(0, 5);
      const interactions = await noodle.listInteractions(posts.map((post) => post.id));
      const map = new Map(accounts.map((other) => [other.id, other]));
      const recent: string[] = [];
      for (const post of posts) recent.push(await describePost(noodle, post, map, interactions, false));
      const location = account.settings.profile.location?.trim();
      return [
        `${accountLabel(account)}${account.kind === "persona" ? " (the user)" : ""}`,
        account.bio ? `Bio: ${clip(account.bio, 500)}` : "Bio: (none)",
        location ? `Location: ${location}` : "",
        `Follows ${following.length}${
          following.length
            ? `: ${following
                .slice(0, 12)
                .map((id) => names.get(id) ?? "someone")
                .join(", ")}`
            : ""
        }. Followed by ${followers.length}${
          followers.length
            ? `: ${followers
                .slice(0, 12)
                .map((other) => other.displayName)
                .join(", ")}`
            : ""
        }.`,
        recent.length ? `Latest posts:\n${recent.join("\n")}` : "No posts yet.",
      ]
        .filter(Boolean)
        .join("\n");
    },

    /** What has happened around an account lately: replies, likes, mentions, follows of their things. */
    async notifications(account: NoodleAccount, hours = 72): Promise<string> {
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();
      const digests = (await noodle.listDigests({ since, limit: 80 }))
        .filter((digest) => digest.accountIds.includes(account.id))
        .slice(0, 15);
      if (digests.length === 0) return "Nothing new around them.";
      return `Newest first.\n${digests
        .map(
          (digest) =>
            `- ${age(digest.createdAt)}: ${clip(digest.content, 300)}${digest.sourcePostId ? ` [post ${digest.sourcePostId}]` : ""}`,
        )
        .join("\n")}`;
    },

    /** What a vote needs: the option as the poll has it, and no earlier vote by this account. */
    async checkVote(accountId: string, postId: string, option: string): Promise<{ optionId: string } | string> {
      const post = await noodle.getPostById(postId.trim());
      if (!post) return "No Noodle post with that id. noodle_feed lists them.";
      const poll = readNoodlePollFromMetadata(post.metadata);
      if (!poll) return "That post has no poll.";
      const wanted = option.trim().toLowerCase();
      const chosen =
        poll.options.find((entry) => entry.id === wanted || entry.label.toLowerCase() === wanted) ??
        poll.options[Number.parseInt(wanted, 10) - 1];
      if (!chosen) return `Choose one of: ${poll.options.map((entry, at) => `${at + 1}. ${entry.label}`).join("; ")}.`;
      const voted = (await noodle.listInteractions([post.id])).some(
        (entry) => entry.type === "vote" && entry.actorAccountId === accountId,
      );
      return voted ? "They already voted in that poll." : { optionId: chosen.id };
    },

    /** Their own post or comment, for editing and deleting: nobody else's. */
    async checkOwned(accountId: string, postId?: string, interactionId?: string): Promise<string | null> {
      if (interactionId) {
        const comment = await noodle.getInteractionById(interactionId.trim());
        if (!comment || comment.type !== "reply") return "No comment with that id. read_noodle_post lists them.";
        return comment.actorAccountId === accountId ? null : "That comment is not theirs.";
      }
      const post = postId ? await noodle.getPostById(postId.trim()) : null;
      if (!post) return "No Noodle post with that id. noodle_feed lists them.";
      return post.authorAccountId === accountId ? null : "That post is not theirs.";
    },

    async hasInteraction(accountId: string, postId: string, type: "like" | "repost"): Promise<boolean> {
      return (await noodle.listInteractions([postId])).some(
        (entry) => entry.type === type && entry.actorAccountId === accountId,
      );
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

/** Saves a picture from the workspace into the character's own gallery; its Noodle-servable address. */
async function attachPicture(
  db: DB,
  account: NoodleAccount,
  imagePath: string,
  prompt: string,
): Promise<string | null> {
  try {
    const buffer = await readFile(imagePath);
    const ext = extname(imagePath).slice(1) || "png";
    const filePath = saveImageToDisk(`characters/${account.entityId}`, buffer.toString("base64"), ext);
    await createCharacterGalleryStorage(db).create({
      characterId: account.entityId,
      filePath,
      prompt: prompt.slice(0, 500),
      provider: "reagent",
      model: "",
    });
    return `/api/characters/${encodeURIComponent(account.entityId)}/gallery/file/${encodeURIComponent(basename(filePath))}`;
  } catch (error) {
    logger.warn(error, "[reagent] Could not attach %s to a Noodle post", imagePath);
    return null;
  }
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
        const poll = action.poll ? createNoodlePoll(action.poll) : null;
        const imageUrl = action.imagePath ? await attachPicture(db, account, action.imagePath, action.content) : null;
        const post = await noodle.createPost({
          authorAccountId: account.id,
          content: action.content,
          imageUrl,
          quotePostId: action.quotePostId ?? null,
          source: "manual",
          metadata: {
            mentionedAccountIds: mentioned.map((entry) => entry.id),
            mentionedEntityIds: mentioned.map((entry) => entry.entityId),
            ...(poll ? { poll } : {}),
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

      if (action.kind === "follow") {
        const result = await noodle.updateAccountFollow(account.id, action.targetAccountId, action.followed);
        if (result?.changed && action.followed)
          refs.push({ kind: "follow", id: account.id, targetId: action.targetAccountId });
        continue;
      }

      if (action.kind === "profile") {
        await noodle.updateAccountProfile(account.id, {
          ...(action.bio !== undefined ? { bio: action.bio.slice(0, 500) } : {}),
          profile: {
            ...(action.location !== undefined ? { location: action.location.slice(0, 120) } : {}),
            profileManuallyEdited: true,
          },
        });
        continue;
      }

      if (action.kind === "edit" || action.kind === "delete") {
        if (action.interactionId) {
          if (action.kind === "delete") await noodle.deleteInteractionById(action.interactionId);
          else await noodle.updateInteraction(action.interactionId, { content: action.content, imageUrl: null });
        } else if (action.postId) {
          if (action.kind === "delete") await noodle.deletePost(action.postId);
          else await noodle.updatePost(action.postId, { content: action.content });
        }
        continue;
      }

      if (action.kind === "unlike" || action.kind === "unrepost") {
        await noodle.deleteInteraction(action.postId, {
          actorAccountId: account.id,
          type: action.kind === "unlike" ? "like" : "repost",
          parentInteractionId: null,
        });
        continue;
      }

      const post = await noodle.getPostById(action.postId);
      if (!post) continue;
      const imageUrl =
        action.kind === "reply" && action.imagePath
          ? await attachPicture(db, account, action.imagePath, action.content)
          : null;
      const interaction = await noodle.createInteraction(post.id, {
        actorAccountId: account.id,
        type: action.kind,
        content: action.kind === "reply" ? action.content : action.kind === "vote" ? action.optionId : null,
        imageUrl,
        parentInteractionId: action.kind === "reply" ? (action.parentInteractionId ?? null) : null,
      });
      if (!interaction) continue;
      if (action.kind !== "like") {
        const parent = interaction.parentInteractionId
          ? await noodle.getInteractionById(interaction.parentInteractionId)
          : null;
        const poll = readNoodlePollFromMetadata(post.metadata);
        const said =
          action.kind === "vote"
            ? `${poll?.question ?? "a poll"}: ${poll?.options.find((entry) => entry.id === action.optionId)?.label ?? ""}`
            : interaction.content || (interaction.imageUrl ? "shared an image" : post.content);
        const verb = action.kind === "reply" ? "replied on" : action.kind === "repost" ? "reposted" : "voted in";
        await noodle.createDigest({
          accountIds: Array.from(
            new Set([account.id, post.authorAccountId, parent?.actorAccountId].filter(Boolean) as string[]),
          ),
          content: `${label} ${verb} a Noodle post: ${said}`,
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
  const list = refs.filter(
    (ref): ref is ReagentNoodleRef =>
      !!ref && typeof ref === "object" && typeof (ref as ReagentNoodleRef).id === "string",
  );
  const failed = (error: unknown) => logger.warn(error, "[reagent] Noodle retract failed");
  // Interactions first: a post's own deletion takes its replies with it, and the rest are loose ones.
  for (const ref of list.filter((entry) => entry.kind === "interaction")) {
    await noodle.deleteInteractionById(ref.id).catch(failed);
  }
  for (const ref of list.filter((entry) => entry.kind === "post")) await noodle.deletePost(ref.id).catch(failed);
  for (const ref of list.filter((entry) => entry.kind === "follow" && entry.targetId)) {
    await noodle.updateAccountFollow(ref.id, ref.targetId!, false).catch(failed);
  }
}
