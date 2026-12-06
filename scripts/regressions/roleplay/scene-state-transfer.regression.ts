import assert from "node:assert/strict";
import type { GameState, PresentCharacter } from "@marinara-engine/shared";

// The regression runner owns the disposable data directory; never open the user's profile.
assert.ok(process.env.DATA_DIR, "Run this fixture with scripts/run-regressions.mjs");
process.env.NODE_ENV = "test";
const { createFileNativeDB } = await import("../../../packages/server/src/db/file-backed-store.js");
const { createChatsStorage } = await import("../../../packages/server/src/services/storage/chats.storage.js");
const { createGameStateStorage } = await import("../../../packages/server/src/services/storage/game-state.storage.js");
const {
  materializeWorkspace,
  holdReagentWorkspace,
  foldWorkspaceState,
  anchorForUserEdit,
  userEditsAfterSwipeRemoval,
} = await import("../../../packages/server/src/services/reagent/reagent-workspace.js");
const { seedSceneState, returnSceneState, diffReturnedFiles, mergeReturnedCharacters } =
  await import("../../../packages/server/src/services/generation/scene-state-transfer.js");
const db = await createFileNativeDB();
const chats = createChatsStorage(db);
const states = createGameStateStorage(db);
const person = (name: string, notes: string): PresentCharacter => ({
  characterId: name,
  name,
  emoji: "",
  mood: "calm",
  appearance: null,
  outfit: null,
  thoughts: null,
  customFields: {},
  stats: [],
  notes,
  limbs: { hand: "holding the key" },
});
const snapshot = (
  chatId: string,
  messageId: string,
  presentCharacters: PresentCharacter[],
): Omit<GameState, "id" | "createdAt"> => ({
  chatId,
  messageId,
  swipeIndex: 0,
  presentCharacters,
  date: "2026-11-20",
  time: "10:00",
  location: "Library",
  weather: null,
  temperature: null,
  recentEvents: [],
  playerStats: null,
  personaStats: null,
  committed: true,
});
try {
  const origin = await chats.create({ name: "Origin", mode: "conversation", characterIds: [] });
  const scene = await chats.create({ name: "Scene", mode: "roleplay", characterIds: [] });
  assert.ok(origin && scene);
  await chats.patchMetadata(scene.id, { enableAgents: false, activeAgentIds: [] });
  const originReply = await chats.createMessage({ chatId: origin.id, role: "assistant", content: "Before the scene." });
  const opening = await chats.createMessage({ chatId: scene.id, role: "assistant", content: "Welcome." });
  assert.ok(originReply && opening);
  await states.create(snapshot(origin.id, originReply.id, [person("Alice", "tired"), person("Bob", "waiting")]));
  await chats.patchMetadata(origin.id, {
    reagent: { enabled: true },
    enableAgents: true,
    activeAgentIds: ["character-tracker"],
    reagentUserFileEdits: [
      { path: "memory.md", content: "They know the library.", afterMessageId: null, at: new Date().toISOString() },
    ],
  });
  await seedSceneState({ db, originChatId: origin.id, sceneChatId: scene.id, openingMessageId: opening.id });
  const metadata = (await chats.getById(scene.id))!.metadata;
  const sceneMeta = typeof metadata === "string" ? JSON.parse(metadata) : metadata;
  assert.equal(sceneMeta.enableAgents, false, "upstream's Roleplay profile controls agent switches");
  assert.deepEqual(sceneMeta.activeAgentIds, []);
  assert.equal(sceneMeta.reagent.enabled, true, "custom settings carry when the profile has no override");
  const seeded = await states.getLatest(scene.id);
  assert.equal(seeded?.messageId, opening.id, "the snapshot follows upstream's separate character opening");
  assert.equal(JSON.parse(String(seeded?.presentCharacters))[0].notes, "tired");
  assert.equal((await materializeWorkspace(db, scene.id)).state["memory.md"], "They know the library.");

  const profileScene = await chats.create({ name: "Profile scene", mode: "roleplay", characterIds: [] });
  assert.ok(profileScene);
  await chats.patchMetadata(profileScene.id, { reagent: { enabled: false } });
  const profileOpening = await chats.createMessage({ chatId: profileScene.id, role: "assistant", content: "Hello." });
  assert.ok(profileOpening);
  await seedSceneState({
    db,
    originChatId: origin.id,
    sceneChatId: profileScene.id,
    openingMessageId: profileOpening.id,
  });
  const profileMetadata = (await chats.getById(profileScene.id))!.metadata;
  const profileMeta = typeof profileMetadata === "string" ? JSON.parse(profileMetadata) : profileMetadata;
  assert.equal(profileMeta.reagent.enabled, false, "the Roleplay profile's explicit custom settings win too");
  assert.equal((await materializeWorkspace(db, profileScene.id)).state["memory.md"], "They know the library.");

  // A read while a reply holds the workspace cannot erase its in-flight writes.
  const release = holdReagentWorkspace(scene.id);
  try {
    assert.equal((await materializeWorkspace(db, scene.id, { unlessHeld: true })).held, true);
  } finally {
    release();
  }

  await states.create(snapshot(scene.id, opening.id, [person("Alice", "rested")]));
  await chats.updateMessageExtra(opening.id, {
    reagentFiles: { "memory.md": "They found the book.", "characters/alice.md": "Keeps the key." },
  });
  const returnReply = await chats.createMessage({ chatId: origin.id, role: "narrator", content: "They returned." });
  assert.ok(returnReply);
  const returned = await returnSceneState({
    db,
    sceneChatId: scene.id,
    originChatId: origin.id,
    returnMessageId: returnReply.id,
  });
  assert.equal(returned.tracker, true);
  assert.deepEqual(new Set(returned.files), new Set(["memory.md", "characters/alice.md"]));
  const people = JSON.parse(String((await states.getLatest(origin.id))?.presentCharacters));
  assert.deepEqual(
    people.map((row: PresentCharacter) => [row.name, row.notes]),
    [
      ["Alice", "rested"],
      ["Bob", "waiting"],
    ],
  );
  const workspace = await materializeWorkspace(db, origin.id);
  assert.equal(workspace.state["memory.md"], "They found the book.");
  assert.equal(workspace.state["characters/alice.md"], "Keeps the key.");

  // A legacy scene that was never seeded cannot overwrite the origin with its empty state.
  const legacy = await chats.create({ name: "Legacy", mode: "roleplay", characterIds: [] });
  assert.ok(legacy);
  assert.deepEqual(
    await returnSceneState({ db, sceneChatId: legacy.id, originChatId: origin.id, returnMessageId: null }),
    { tracker: false, files: [] },
  );

  // What changed at home while the scene ran is kept: the scene only brings back what it changed itself.
  const home = await chats.create({ name: "Home", mode: "conversation", characterIds: [] });
  const away = await chats.create({ name: "Away", mode: "roleplay", characterIds: [] });
  assert.ok(home && away);
  const homeReply = await chats.createMessage({ chatId: home.id, role: "assistant", content: "Before." });
  const awayOpening = await chats.createMessage({ chatId: away.id, role: "assistant", content: "Welcome." });
  assert.ok(homeReply && awayOpening);
  await states.create(snapshot(home.id, homeReply.id, [person("Alice", "tired"), person("Bob", "waiting")]));
  await chats.patchMetadata(home.id, {
    reagentUserFileEdits: [
      { path: "memory.md", content: "Line one.\n", afterMessageId: null, at: new Date().toISOString() },
      { path: "characters/bob.md", content: "Bob waits.", afterMessageId: null, at: new Date().toISOString() },
    ],
  });
  await seedSceneState({ db, originChatId: home.id, sceneChatId: away.id, openingMessageId: awayOpening.id });
  // Meanwhile at home: a reply moves Bob and the clock on, and writes to both files.
  const laterReply = await chats.createMessage({ chatId: home.id, role: "assistant", content: "Meanwhile." });
  assert.ok(laterReply);
  await states.create({
    ...snapshot(home.id, laterReply.id, [person("Alice", "tired"), person("Bob", "gone home")]),
    time: "18:00",
  });
  await chats.updateMessageExtra(laterReply.id, {
    reagentFiles: { "memory.md": "Line one.\nHome line.\n", "characters/bob.md": "Bob went home." },
  });
  // In the scene: Alice changes, the place changes, and memory gains a line. Bob and his file are only carried.
  const awayReply = await chats.createMessage({ chatId: away.id, role: "assistant", content: "Later." });
  assert.ok(awayReply);
  await states.create({
    ...snapshot(away.id, awayReply.id, [person("Alice", "rested"), person("Bob", "waiting")]),
    location: "Harbour",
  });
  await chats.updateMessageExtra(awayReply.id, { reagentFiles: { "memory.md": "Line one.\nScene line.\n" } });
  const homeReturn = await chats.createMessage({ chatId: home.id, role: "narrator", content: "They returned." });
  assert.ok(homeReturn);
  const broughtBack = await returnSceneState({
    db,
    sceneChatId: away.id,
    originChatId: home.id,
    returnMessageId: homeReturn.id,
  });
  assert.deepEqual(broughtBack.files, ["memory.md"], "a file the scene only carried is not brought back");
  const homeRow = await states.getByChatAndMessage(home.id, laterReply.id, 0);
  assert.deepEqual(
    JSON.parse(String(homeRow?.presentCharacters)).map((row: PresentCharacter) => [row.name, row.notes]),
    [
      ["Alice", "rested"],
      ["Bob", "gone home"],
    ],
    "a person the scene only carried keeps what happened to them at home",
  );
  assert.equal(homeRow?.location, "Harbour", "a world field the scene changed comes back");
  assert.equal(homeRow?.time, "18:00", "a world field the scene left alone keeps the home value");
  const homeFiles = (await materializeWorkspace(db, home.id)).state;
  assert.equal(homeFiles["memory.md"], "Line one.\nHome line.\nScene line.\n", "both sides' added lines are kept");
  assert.equal(homeFiles["characters/bob.md"], "Bob went home.");
  assert.deepEqual(diffReturnedFiles({ a: "home" }, { a: "scene" }, { a: "start" }), { a: "scene" });
  assert.deepEqual(
    diffReturnedFiles({ a: "x" }, { a: "y" }),
    { a: "y" },
    "without a starting copy the scene's files win",
  );
  assert.deepEqual(
    mergeReturnedCharacters([person("Alice", "a")], [person("Alice", "b"), person("Cara", "new")]).map(
      (row) => row.notes,
    ),
    ["b", "new"],
  );

  // A hand edit of a file the shown reply wrote belongs to that swipe; any other edit sits before the reply.
  const user = { id: "u1", role: "user", extra: {}, activeSwipeIndex: 0 };
  const reply = (swipe: number, files: Record<string, string>) => ({
    id: "r1",
    role: "assistant",
    extra: { reagentFiles: files },
    activeSwipeIndex: swipe,
  });
  const at = new Date().toISOString();
  const firstSwipe = [user, reply(0, { "memory.md": "old swipe note" })];
  assert.deepEqual(anchorForUserEdit(firstSwipe, "memory.md"), { afterMessageId: "r1", afterSwipeIndex: 0 });
  assert.deepEqual(anchorForUserEdit(firstSwipe, "characters/bob.md"), { afterMessageId: "u1" });
  assert.deepEqual(anchorForUserEdit([user], "memory.md"), { afterMessageId: "u1" });
  assert.deepEqual(anchorForUserEdit([], "memory.md"), { afterMessageId: null });
  const edits = [
    { path: "memory.md", content: "old swipe note, fixed", ...anchorForUserEdit(firstSwipe, "memory.md"), at },
    { path: "characters/bob.md", content: "Bob, by hand", ...anchorForUserEdit(firstSwipe, "characters/bob.md"), at },
  ];
  assert.equal(foldWorkspaceState(firstSwipe, edits)["memory.md"], "old swipe note, fixed");
  const regenerated = [user, reply(1, { "memory.md": "new swipe note", "characters/bob.md": "Bob, by hand, plus" })];
  const afterRegenerate = foldWorkspaceState(regenerated, edits);
  assert.equal(
    afterRegenerate["memory.md"],
    "new swipe note",
    "the old swipe's edit must not replace the new swipe's file",
  );
  assert.equal(afterRegenerate["characters/bob.md"], "Bob, by hand, plus", "the new swipe writes on top of the edit");
  assert.equal(
    foldWorkspaceState(regenerated, edits, { beforeMessageId: "r1" })["characters/bob.md"],
    "Bob, by hand",
    "a regeneration is written with the edit in view",
  );
  assert.equal(
    foldWorkspaceState(firstSwipe, edits)["memory.md"],
    "old swipe note, fixed",
    "swiping back shows it again",
  );
  const replyDeleted = foldWorkspaceState([user], edits);
  assert.equal(replyDeleted["memory.md"], undefined, "an edit of a file its reply wrote goes with the reply");
  assert.equal(replyDeleted["characters/bob.md"], "Bob, by hand", "an edit made before the reply stays");
  // Removing swipe 0 moves swipe 1's edits down and drops swipe 0's own.
  const secondSwipeEdit = { path: "memory.md", content: "second", afterMessageId: "r1", afterSwipeIndex: 1, at };
  assert.deepEqual(userEditsAfterSwipeRemoval([edits[0]!, edits[1]!, secondSwipeEdit], "r1", 0), [
    edits[1],
    { ...secondSwipeEdit, afterSwipeIndex: 0 },
  ]);

  // The tracker never falls back to a discarded swipe's row: a reply without a row of its own shows
  // the last row on a swipe that is on screen.
  const sparse = await chats.create({ name: "Sparse", mode: "roleplay", characterIds: [] });
  assert.ok(sparse);
  const first = await chats.createMessage({ chatId: sparse.id, role: "assistant", content: "One." });
  const second = await chats.createMessage({ chatId: sparse.id, role: "assistant", content: "Two." });
  assert.ok(first && second);
  await states.create(snapshot(sparse.id, first.id, [person("Alice", "from the first reply")]));
  // The second reply's first swipe wrote a row and was continued from; the swipe shown now (1) wrote none.
  await states.create(snapshot(sparse.id, second.id, [person("Alice", "from the discarded swipe")]));
  const shown = [
    { id: first.id, activeSwipeIndex: 0 },
    { id: second.id, activeSwipeIndex: 1 },
  ];
  const options = { preferLatestVisible: true, visibleAnchor: { messageId: second.id, swipeIndex: 1 } };
  const withoutTranscript = await states.getForGeneration(sparse.id, options);
  assert.equal(JSON.parse(String(withoutTranscript?.presentCharacters))[0].notes, "from the discarded swipe");
  const withTranscript = await states.getForGeneration(sparse.id, { ...options, visibleMessages: shown });
  assert.equal(JSON.parse(String(withTranscript?.presentCharacters))[0].notes, "from the first reply");
} finally {
  await db._fileStore.close();
}
console.info("Scene state transfer regression passed.");
