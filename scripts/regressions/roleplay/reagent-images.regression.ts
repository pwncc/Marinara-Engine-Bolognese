import assert from "node:assert/strict";
import {
  DEFAULT_REAGENT_IMAGE_LIMITS,
  REAGENT_IMAGE_LIMIT_MAX,
  normalizeReagentImageLimits,
} from "../../../packages/shared/src/types/reagent.js";

// The picture limits are one saved setting: whole numbers from 1 up to the maximum, defaults otherwise.
assert.deepEqual(normalizeReagentImageLimits(null), DEFAULT_REAGENT_IMAGE_LIMITS);
assert.deepEqual(normalizeReagentImageLimits({ drafts: "60", sent: 40.9 }), { drafts: 60, sent: 40 });
assert.deepEqual(normalizeReagentImageLimits({ drafts: 0, sent: -3 }), DEFAULT_REAGENT_IMAGE_LIMITS);
assert.deepEqual(normalizeReagentImageLimits({ drafts: "many", sent: 1e9 }), {
  drafts: DEFAULT_REAGENT_IMAGE_LIMITS.drafts,
  sent: REAGENT_IMAGE_LIMIT_MAX,
});

console.log("REagent picture limits are clamped to whole numbers within range.");

// send_image takes any picture file, not only a draft: a page put together in the workspace goes
// out with the reply and lands in the gallery. The stores read their folders at import, so the
// scratch folders are set first.
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dataDir = mkdtempSync(join(tmpdir(), "marinara-reagent-images-"));
const workspaceDir = join(dataDir, "workspace");
process.env.DATA_DIR = dataDir;
process.env.FILE_STORAGE_DIR = join(dataDir, "storage");
const { DEFAULT_REAGENT_SETTINGS } = await import("../../../packages/shared/src/index.js");
const { createFileNativeDB } = await import("../../../packages/server/src/db/file-backed-store.js");
const { createReagentImageTools, persistReagentSentImages, saveReagentImageLimits } =
  await import("../../../packages/server/src/services/reagent/reagent-images.js");
const fileDb = await createFileNativeDB();
const db = fileDb as never;

try {
  mkdirSync(join(workspaceDir, "comic"), { recursive: true });
  const page = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const name of ["page1.png", "page2.png", "page3.png"]) writeFileSync(join(workspaceDir, "comic", name), page);
  writeFileSync(join(workspaceDir, "comic", "notes.txt"), "not a picture");
  writeFileSync(join(workspaceDir, "comic", "fake.png"), "not a picture either");

  await saveReagentImageLimits(db, { drafts: 5, sent: 2 });
  const chosen: Array<{ path: string; plainFile?: boolean; width: number }> = [];
  const tools = createReagentImageTools({
    db,
    chatId: "scratch",
    chatMeta: {},
    workspaceDir,
    settings: { ...DEFAULT_REAGENT_SETTINGS, enabled: true },
    people: [],
    persona: null,
    onSend: (draft) => chosen.push(draft),
  });

  await assert.rejects(tools.send({ image: "comic/notes.txt" }), /not an image file/);
  await assert.rejects(tools.send({ image: "comic/fake.png" }), /not a readable image/);
  await assert.rejects(tools.send({ image: "comic/missing.png" }), /No file at/);
  await tools.send({ image: "comic/page1.png" });
  // The old argument name and an absolute path both still work.
  await tools.send({ draft: join(workspaceDir, "comic", "page2.png") });
  assert.match((await tools.send({ image: "comic/page1.png" })).text, /already going out/);
  await assert.rejects(tools.send({ image: "comic/page3.png" }), /at most 2 pictures/);
  assert.deepEqual(
    chosen.map((draft) => [draft.path, draft.plainFile, draft.width]),
    [
      ["comic/page1.png", true, 1],
      ["comic/page2.png", true, 1],
    ],
  );

  const attachments = await persistReagentSentImages({ db, chatId: "scratch", workspaceDir, drafts: chosen as never });
  assert.equal(attachments.length, 2);
  assert.match(String(attachments[0]!.url), /^\/api\/gallery\/file\/scratch\//);
  assert.ok(attachments[0]!.galleryId);
  console.log("REagent sends plain picture files as well as drafts, within the saved limit.");
} finally {
  await fileDb._fileStore.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
}
