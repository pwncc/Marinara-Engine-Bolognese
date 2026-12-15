// REagent's Noodle tools: the writer reads the feed, and a character it speaks for posts, replies and
// likes once the reply is saved. The user's persona never acts, an uninvited character cannot, and a
// regenerated reply takes back what the one it replaced had put out.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REAGENT_SETTINGS } from "../../../packages/shared/src/index.js";
import type { DB } from "../../../packages/server/src/db/connection.js";
import { createFileNativeDB } from "../../../packages/server/src/db/file-backed-store.js";
import { createNoodleStorage } from "../../../packages/server/src/services/storage/noodle.storage.js";
import {
  applyReagentNoodleActions,
  retractReagentNoodle,
  type ReagentNoodleAction,
} from "../../../packages/server/src/services/reagent/reagent-noodle.js";
import {
  buildReagentPromptBlock,
  createReagentExecutor,
  reagentToolDefinitions,
} from "../../../packages/server/src/services/reagent/reagent-tools.js";

const storageDir = mkdtempSync(join(tmpdir(), "marinara-reagent-noodle-"));
const workspaceDir = mkdtempSync(join(tmpdir(), "marinara-reagent-noodle-ws-"));
process.env.FILE_STORAGE_DIR = storageDir;
const fileDb = await createFileNativeDB();
const db = fileDb as unknown as DB;

try {
  const noodle = createNoodleStorage(db);
  const mira = await noodle.upsertAccountFromProfile({
    kind: "character",
    entityId: "c-mira",
    displayName: "Mira",
    invited: true,
  });
  await noodle.upsertAccountFromProfile({ kind: "character", entityId: "c-tom", displayName: "Tom", invited: false });
  const persona = await noodle.upsertAccountFromProfile({ kind: "persona", entityId: "p1", displayName: "Sam" });
  const userPost = await noodle.createPost({ authorAccountId: persona.id, content: "Anyone else up this late?" });
  assert.ok(userPost);

  const settings = {
    ...DEFAULT_REAGENT_SETTINGS,
    enabled: true,
    tools: { ...DEFAULT_REAGENT_SETTINGS.tools, noodle: true },
  };
  const queued: ReagentNoodleAction[] = [];
  const executor = createReagentExecutor({
    db,
    chatId: "scratch",
    chatName: "Scratch",
    settings,
    workspaceDir,
    characters: [
      { id: "c-mira", name: "Mira" },
      { id: "c-tom", name: "Tom" },
    ],
    trackerCharacters: [],
    scene: { date: "", time: "", location: "", weather: "", temperature: "", recentEvents: [] } as never,
    callingCharacterId: "c-mira",
    onStatusPatch: () => {},
    onRosterRemove: () => {},
    onScenePatch: () => {},
    onFileVersion: () => {},
    onNoodleAction: (action) => queued.push(action),
  });
  let calls = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await executor.execute({
      id: `call-${++calls}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    return { ok: outcome.result.success, text: outcome.result.result };
  };

  // the family is off until switched on, and its tools exist only then
  const names = (on: boolean) =>
    reagentToolDefinitions({ ...settings, tools: { ...settings.tools, noodle: on } }).map((tool) => tool.function.name);
  assert.ok(!names(false).includes("noodle_post"));
  assert.ok(
    [
      "noodle_feed",
      "read_noodle_post",
      "noodle_post",
      "noodle_reply",
      "noodle_like",
      "noodle_vote",
      "noodle_follow",
      "noodle_repost",
      "noodle_profile",
    ].every((n) => names(true).includes(n)),
  );
  assert.match(
    buildReagentPromptBlock({ settings, workspaceDir: "w", memory: "", toolNames: [] }),
    /Noodle: the characters and the user share/,
  );

  // reading
  let result = await call("noodle_feed", {});
  assert.ok(result.ok, result.text);
  assert.match(result.text, new RegExp(`\\[${userPost.id}\\] Sam .*Anyone else up this late`));
  result = await call("read_noodle_post", { post: userPost.id });
  assert.match(result.text, /No replies yet/);
  assert.equal((await call("read_noodle_post", { post: "nope" })).ok, false);

  // acting: queued, not done, and only as an invited character of this chat
  result = await call("noodle_post", { content: "Kettle's on. Awake if anyone wants tea." });
  assert.ok(result.ok, result.text);
  assert.equal(queued.length, 1);
  assert.equal((await noodle.listPosts()).length, 1, "nothing goes out before the reply is saved");
  result = await call("noodle_post", { character: "Tom", content: "hi" });
  assert.equal(result.ok, false, "a character the user has not invited cannot post");
  assert.match(result.text, /no Noodle account/);
  result = await call("noodle_post", { character: "Sam", content: "as the user" });
  assert.equal(result.ok, false, "the user's persona never acts through these tools");
  assert.ok((await call("noodle_reply", { post: userPost.id, content: "I am. Why?" })).ok);
  assert.equal((await call("noodle_reply", { post: "missing", content: "x" })).ok, false);
  assert.ok((await call("noodle_like", { post: userPost.id })).ok);
  assert.ok((await call("noodle_post", { content: "second" })).ok);
  assert.equal((await call("noodle_post", { content: "third" })).ok, false, "two posts is the most a reply gets");

  // the reply is saved: it goes out, with a digest the chats and the world read
  const refs = await applyReagentNoodleActions(db, queued.splice(0));
  assert.deepEqual(
    refs.map((ref) => ref.kind),
    ["post", "interaction", "interaction", "post"],
  );
  const posts = await noodle.listPosts();
  assert.equal(posts.length, 3);
  assert.ok(posts.some((post) => post.content.startsWith("Kettle's on") && post.authorAccountId === mira.id));
  const digests = (await noodle.listDigests()).map((digest) => digest.content);
  assert.ok(digests.some((text) => text.includes("Mira (@") && text.includes("posted on Noodle: Kettle's on")));
  assert.ok(digests.some((text) => text.includes("replied on a Noodle post: I am. Why?")));
  result = await call("read_noodle_post", { post: userPost.id });
  assert.match(result.text, /Mira .*: I am\. Why\?/);
  assert.equal((await call("noodle_like", { post: userPost.id })).ok, false, "a second like is refused");
  // (the cap counts per reply, so a new executor would start again; liking twice is refused by the post itself)

  // ── the rest of the app: polls, votes, reposts, follows, pictures, profile, edits and deletions ──
  const queue2: ReagentNoodleAction[] = [];
  const executor2 = createReagentExecutor({
    db,
    chatId: "scratch",
    chatName: "Scratch",
    settings,
    workspaceDir,
    characters: [{ id: "c-mira", name: "Mira" }],
    trackerCharacters: [],
    scene: { date: "", time: "", location: "", weather: "", temperature: "", recentEvents: [] } as never,
    callingCharacterId: "c-mira",
    onStatusPatch: () => {},
    onRosterRemove: () => {},
    onScenePatch: () => {},
    onFileVersion: () => {},
    onNoodleAction: (action) => queue2.push(action),
  });
  const call2 = async (name: string, args: Record<string, unknown>) => {
    const outcome = await executor2.execute({
      id: `call2-${++calls}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    return { ok: outcome.result.success, text: outcome.result.result };
  };
  // a one-pixel picture in the workspace, as a draft from generate_image would be
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  );
  mkdirSync(join(workspaceDir, "images"), { recursive: true });
  writeFileSync(join(workspaceDir, "images", "img-1.png"), png);
  writeFileSync(join(workspaceDir, "images", "clip.mp4"), Buffer.from("not really a video"));

  result = await call2("noodle_post", { content: "x", poll: { question: "Tea?", options: ["only one"] } });
  assert.equal(result.ok, false, "a poll needs two options");
  result = await call2("noodle_post", { content: "x", image: "images/clip.mp4" });
  assert.equal(result.ok, false);
  assert.match(result.text, /pictures only/, "Noodle has no video");
  result = await call2("noodle_post", {
    content: "Settle this for me",
    poll: { question: "Tea or coffee?", options: ["Tea", "Coffee"] },
    image: "images/img-1.png",
  });
  assert.ok(result.ok, result.text);
  const stagedPost = queue2.splice(0);
  const staged = await applyReagentNoodleActions(db, stagedPost);
  assert.equal(staged.length, 1);
  const pollPost = (await noodle.getPostById(staged[0]!.id))!;
  assert.ok(pollPost.imageUrl?.startsWith("/api/characters/c-mira/gallery/file/"), "the picture is in her gallery");
  assert.match((await call2("read_noodle_post", { post: pollPost.id })).text, /Poll: Tea or coffee\? — Tea \/ Coffee/);

  // the user's own poll: Mira votes once
  const userPoll = await noodle.createPost({
    authorAccountId: persona.id,
    content: "Which one?",
    metadata: {
      poll: {
        question: "Pizza or pasta?",
        options: [
          { id: "option-1", label: "Pizza" },
          { id: "option-2", label: "Pasta" },
        ],
      },
    },
  });
  assert.ok(userPoll);
  assert.equal((await call2("noodle_vote", { post: userPoll.id, option: "Sushi" })).ok, false);
  assert.equal((await call2("noodle_vote", { post: userPost.id, option: "1" })).ok, false, "no poll there");
  assert.ok((await call2("noodle_vote", { post: userPoll.id, option: "pasta" })).ok);
  const voteRefs = await applyReagentNoodleActions(db, queue2.splice(0));
  assert.equal(
    (await noodle.listInteractions([userPoll.id])).find((entry) => entry.type === "vote")?.content,
    "option-2",
  );
  assert.equal((await call2("noodle_vote", { post: userPoll.id, option: "1" })).ok, false, "one vote per poll");

  // repost, follow, profile
  assert.ok((await call2("noodle_repost", { post: userPost.id })).ok);
  assert.ok((await call2("noodle_follow", { who: "Sam" })).ok, "anyone can be followed, the user too");
  assert.equal((await call2("noodle_follow", { who: "Nobody Real" })).ok, false);
  assert.equal((await call2("noodle_follow", { who: "Mira" })).ok, false, "not herself");
  assert.ok((await call2("noodle_set_profile", { bio: "Runs a bike shop. Tea first.", location: "Leeds" })).ok);
  const moreRefs = await applyReagentNoodleActions(db, queue2.splice(0));
  assert.deepEqual(
    moreRefs.map((ref) => ref.kind),
    ["interaction", "follow"],
  );
  const miraNow = (await noodle.getAccountById(mira.id))!;
  assert.deepEqual(miraNow.settings.social.followingAccountIds, [persona.id]);
  assert.equal(miraNow.bio, "Runs a bike shop. Tea first.");
  assert.equal(miraNow.settings.profile.location, "Leeds");
  assert.equal((await call2("noodle_follow", { who: "Sam" })).ok, false, "already following");
  const profile = (await call2("noodle_profile", { who: "Sam" })).text;
  assert.match(profile, /Followed by 1: Mira/);
  assert.match((await call2("noodle_profile", {})).text, /Follows 1: Sam/);
  assert.match((await call2("noodle_notifications", {})).text, /Mira \(@.*(voted in|reposted)/);

  // editing and deleting: their own things only
  assert.equal((await call2("noodle_edit", { post: userPost.id, content: "hijack" })).ok, false);
  assert.equal((await call2("noodle_delete", { post: userPost.id })).ok, false);
  assert.ok((await call2("noodle_edit", { post: pollPost.id, content: "Settle this for me, please" })).ok);
  assert.ok((await call2("noodle_delete", { post: userPost.id, undo: "repost" })).ok);
  await applyReagentNoodleActions(db, queue2.splice(0));
  assert.equal((await noodle.getPostById(pollPost.id))!.content, "Settle this for me, please");
  assert.equal(
    (await noodle.listInteractions([userPost.id])).some((entry) => entry.type === "repost"),
    false,
  );
  assert.ok((await call2("noodle_delete", { post: pollPost.id })).ok);
  await applyReagentNoodleActions(db, queue2.splice(0));
  assert.equal(await noodle.getPostById(pollPost.id), null);

  // a regenerate takes back votes and follows with the rest
  await retractReagentNoodle(db, [...voteRefs, ...moreRefs]);
  assert.equal((await noodle.listInteractions([userPoll.id])).length, 0);
  assert.deepEqual((await noodle.getAccountById(mira.id))!.settings.social.followingAccountIds ?? [], []);

  // a regenerate takes it all back, leaving the user's own post and the digests of what remains
  await retractReagentNoodle(db, refs);
  const after = await noodle.listPosts();
  assert.deepEqual(after.map((post) => post.id).sort(), [userPost.id, userPoll.id].sort());
  assert.equal((await noodle.listInteractions([userPost.id])).length, 0);
  assert.equal((await noodle.listDigests()).length, 0);
  await retractReagentNoodle(db, refs); // taking back twice is harmless
  await retractReagentNoodle(db, undefined);
} finally {
  await fileDb._fileStore.close();
  rmSync(storageDir, { recursive: true, force: true });
  rmSync(workspaceDir, { recursive: true, force: true });
}

process.stdout.write("REagent Noodle regression passed.\n");
