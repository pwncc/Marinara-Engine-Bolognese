// ──────────────────────────────────────────────
// A scene started from a conversation plays in its own roleplay chat. What the
// conversation tracks goes with it and comes back when the scene concludes:
// the tracker snapshot (people's status rows, world state, persona stats), the
// REagent settings and workspace files (memory, dossiers, simulation ledger),
// and the questions it asked. The scene's Roleplay profile chooses which agents run.
// ──────────────────────────────────────────────

import {
  normalizeWorldCustomFields,
  parseTrackerFieldLocks,
  parseTrackerHiddenFields,
  REAGENT_QUESTION_HISTORY,
  REAGENT_QUESTIONS_METADATA_KEY,
  REAGENT_USER_EDITS_METADATA_KEY,
  readReagentQuestions,
  readReagentUserFileEdits,
  type PresentCharacter,
  type ReagentFileVersions,
  type ReagentUserFileEdit,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { resolveVisibleGameStateAnchor } from "../../routes/generate/generate-route-utils.js";
import { copyReagentWorkspace, materializeWorkspace } from "../reagent/reagent-workspace.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createGameStateStorage } from "../storage/game-state.storage.js";

/** Marks a scene chat that started from its origin's state, so concluding it may write that state back. */
export const SCENE_STATE_SEEDED_KEY = "sceneStateSeeded";

/** The tracker a scene started with, kept so its end can tell what the scene changed from what it only carried. */
export const SCENE_TRACKER_SEED_KEY = "sceneTrackerSeed";

const WORLD_FIELDS = ["date", "time", "location", "weather", "temperature"] as const;
type WorldFields = Record<(typeof WORLD_FIELDS)[number], string | null>;
type TrackerSeed = WorldFields & { presentCharacters: PresentCharacter[] };

const worldFieldsOf = (row: Partial<Record<(typeof WORLD_FIELDS)[number], unknown>>): WorldFields =>
  Object.fromEntries(
    WORLD_FIELDS.map((field) => [field, typeof row[field] === "string" ? row[field] : null]),
  ) as WorldFields;

/** Custom settings inherited only when the scene's Roleplay profile did not choose its own. */
const CARRIED_SETTING_KEYS = ["reagent", "trackerFeaturedCharacterKeys", "trackerStatIconOverrides"] as const;

type SnapshotRow = NonNullable<Awaited<ReturnType<ReturnType<typeof createGameStateStorage>["getLatest"]>>>;

function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const parseMetadata = (chat: { metadata?: unknown } | null | undefined) =>
  parseJson<Record<string, unknown>>(chat?.metadata, {});

/** The snapshot a chat currently shows: the last reply's own, else the newest one. */
async function currentSnapshot(db: DB, chatId: string): Promise<SnapshotRow | null> {
  const messages = await createChatsStorage(db).listMessages(chatId);
  return createGameStateStorage(db).getForGeneration(chatId, {
    preferLatestVisible: true,
    visibleAnchor: resolveVisibleGameStateAnchor(messages),
    visibleMessages: messages,
  });
}

/** Rows keyed the way the tracker tells people apart: by card id, else by name. */
const rowKey = (row: PresentCharacter) => row.characterId || `name:${(row.name ?? "").trim().toLowerCase()}`;

/**
 * The scene's people as they ended it, with everyone the scene did not touch left as they were.
 * `seed` is who the scene started with: a row it carried unchanged is not brought back, so what
 * happened to that person in the conversation meanwhile is kept.
 */
export function mergeReturnedCharacters(
  origin: PresentCharacter[],
  scene: PresentCharacter[],
  seed: PresentCharacter[] = [],
): PresentCharacter[] {
  const carried = new Map(seed.map((row) => [rowKey(row), JSON.stringify(row)]));
  const changed = scene.filter((row) => carried.get(rowKey(row)) !== JSON.stringify(row));
  const returned = new Map(changed.map((row) => [rowKey(row), row]));
  const merged = origin.map((row) => returned.get(rowKey(row)) ?? row);
  const known = new Set(origin.map(rowKey));
  return [...merged, ...changed.filter((row) => !known.has(rowKey(row)))];
}

/**
 * What the scene changed in its workspace, as edits to apply to the origin's. `seed` is what the
 * scene started with (the origin's files then): a file the scene left as it found it is not
 * brought back, so the origin's own later changes to it stay. When both sides added to the end of
 * the same file, the scene's additions are appended to the origin's.
 */
export function diffReturnedFiles(
  origin: ReagentFileVersions,
  scene: ReagentFileVersions,
  seed: ReagentFileVersions = origin,
): ReagentFileVersions {
  const changed: ReagentFileVersions = {};
  for (const [path, content] of Object.entries(scene)) {
    const started = seed[path] ?? null;
    const before = origin[path] ?? null;
    if (content === started || content === before) continue;
    const bothAppended =
      typeof content === "string" &&
      typeof started === "string" &&
      typeof before === "string" &&
      before !== started &&
      before.startsWith(started) &&
      content.startsWith(started);
    // ponytail: only appends are merged. Two rewrites of one file still end with the scene's version.
    changed[path] = bothAppended ? before + content.slice(started.length) : content;
  }
  return changed;
}

async function writeSnapshot(
  db: DB,
  target: { chatId: string; messageId: string; swipeIndex: number },
  source: SnapshotRow,
  presentCharacters: PresentCharacter[],
  world: WorldFields = worldFieldsOf(source),
) {
  await createGameStateStorage(db).create({
    chatId: target.chatId,
    messageId: target.messageId,
    swipeIndex: target.swipeIndex,
    ...world,
    worldCustomFields: normalizeWorldCustomFields(parseJson(source.worldCustomFields, [])),
    presentCharacters,
    recentEvents: parseJson(source.recentEvents, []),
    playerStats: parseJson(source.playerStats, null),
    personaStats: parseJson(source.personaStats, null),
    fieldLocks: parseTrackerFieldLocks(source.fieldLocks),
    hiddenTrackerFields: parseTrackerHiddenFields(source.hiddenTrackerFields),
    committed: true,
  });
}

/**
 * Start a scene from its conversation's state. Each part stands alone: one that fails is
 * logged and the scene still opens.
 */
export async function seedSceneState(args: {
  db: DB;
  originChatId: string;
  sceneChatId: string;
  /** The scene's opening reply, which the tracker snapshot is anchored to. */
  openingMessageId: string;
}): Promise<void> {
  const chats = createChatsStorage(args.db);
  const origin = await chats.getById(args.originChatId);
  if (!origin) return;
  const originMeta = parseMetadata(origin);
  const sceneMeta = parseMetadata(await chats.getById(args.sceneChatId));
  const patch: Record<string, unknown> = { [SCENE_STATE_SEEDED_KEY]: true };

  for (const key of CARRIED_SETTING_KEYS) {
    if (sceneMeta[key] === undefined && originMeta[key] !== undefined) {
      patch[key] = structuredClone(originMeta[key]);
    }
  }
  if (originMeta[REAGENT_QUESTIONS_METADATA_KEY] !== undefined) {
    patch[REAGENT_QUESTIONS_METADATA_KEY] = structuredClone(originMeta[REAGENT_QUESTIONS_METADATA_KEY]);
  }

  try {
    const snapshot = await currentSnapshot(args.db, args.originChatId);
    if (snapshot) {
      const presentCharacters = parseJson<PresentCharacter[]>(snapshot.presentCharacters, []);
      await writeSnapshot(
        args.db,
        { chatId: args.sceneChatId, messageId: args.openingMessageId, swipeIndex: 0 },
        snapshot,
        presentCharacters,
      );
      patch[SCENE_TRACKER_SEED_KEY] = { ...worldFieldsOf(snapshot), presentCharacters } satisfies TrackerSeed;
    }
  } catch (err) {
    logger.warn(err, "[scene] Could not carry the tracker into scene %s", args.sceneChatId);
  }

  try {
    // The origin's files become the scene's state before its first message, so swipes and
    // regenerations inside the scene fall back to them rather than to nothing.
    const { state } = await materializeWorkspace(args.db, args.originChatId, { unlessHeld: true });
    const at = new Date().toISOString();
    const seeded: ReagentUserFileEdit[] = Object.entries(state)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([path, content]) => ({ path, content, afterMessageId: null, seed: true, at }));
    if (seeded.length > 0) patch[REAGENT_USER_EDITS_METADATA_KEY] = seeded;
    // Pictures and anything else that is not journaled come along as files.
    await copyReagentWorkspace(args.originChatId, args.sceneChatId);
  } catch (err) {
    logger.warn(err, "[scene] Could not carry the REagent workspace into scene %s", args.sceneChatId);
  }

  await chats.patchMetadata(args.sceneChatId, patch);
  if (patch[REAGENT_USER_EDITS_METADATA_KEY]) {
    await materializeWorkspace(args.db, args.sceneChatId, { unlessHeld: true }).catch((err) =>
      logger.warn(err, "[scene] Could not lay out the workspace of scene %s", args.sceneChatId),
    );
  }
}

/**
 * Bring a concluded scene's state home. Only a scene that started from the origin's state
 * writes back: one that began empty would overwrite the conversation with blanks.
 */
export async function returnSceneState(args: {
  db: DB;
  sceneChatId: string;
  originChatId: string;
  /** The message in the origin that reports the scene's end; file changes land after it. */
  returnMessageId: string | null;
}): Promise<{ tracker: boolean; files: string[] }> {
  const result = { tracker: false, files: [] as string[] };
  const chats = createChatsStorage(args.db);
  const [scene, origin] = await Promise.all([chats.getById(args.sceneChatId), chats.getById(args.originChatId)]);
  if (!scene || !origin || parseMetadata(scene)[SCENE_STATE_SEEDED_KEY] !== true) return result;
  const sceneMeta = parseMetadata(scene);

  try {
    const sceneSnapshot = await currentSnapshot(args.db, args.sceneChatId);
    if (sceneSnapshot) {
      const originMessages = await chats.listMessages(args.originChatId);
      const originSnapshot = await currentSnapshot(args.db, args.originChatId);
      // ponytail: the returned state replaces the snapshot of the conversation's last reply, the
      // one its tracker shows and its next reply starts from. Regenerating that older reply would
      // start from before the scene; anchor to the return message if that ever matters.
      const anchor = resolveVisibleGameStateAnchor(originMessages) ?? { messageId: "", swipeIndex: 0 };
      const seed = parseJson<Partial<TrackerSeed> | null>(sceneMeta[SCENE_TRACKER_SEED_KEY], null);
      // A world field the scene left as it found it keeps what the conversation has now.
      const sceneWorld = worldFieldsOf(sceneSnapshot);
      const world =
        seed && originSnapshot
          ? (Object.fromEntries(
              WORLD_FIELDS.map((field) => [
                field,
                sceneWorld[field] === (seed[field] ?? null) ? worldFieldsOf(originSnapshot)[field] : sceneWorld[field],
              ]),
            ) as WorldFields)
          : sceneWorld;
      await writeSnapshot(
        args.db,
        { chatId: args.originChatId, ...anchor },
        sceneSnapshot,
        mergeReturnedCharacters(
          originSnapshot ? parseJson<PresentCharacter[]>(originSnapshot.presentCharacters, []) : [],
          parseJson<PresentCharacter[]>(sceneSnapshot.presentCharacters, []),
          Array.isArray(seed?.presentCharacters) ? seed.presentCharacters : [],
        ),
        world,
      );
      result.tracker = true;
    }
  } catch (err) {
    logger.warn(err, "[scene] Could not return the tracker from scene %s", args.sceneChatId);
  }

  try {
    const [{ state: sceneState }, { state: originState }] = await Promise.all([
      materializeWorkspace(args.db, args.sceneChatId, { unlessHeld: true }),
      materializeWorkspace(args.db, args.originChatId, { unlessHeld: true }),
    ]);
    // What the scene started with. Scenes opened before the starting files were marked kept them
    // as the edits anchored before the first message.
    const sceneEdits = readReagentUserFileEdits(sceneMeta);
    const marked = sceneEdits.filter((edit) => edit.seed);
    const seedEdits = marked.length > 0 ? marked : sceneEdits.filter((edit) => edit.afterMessageId === null);
    const seedState: ReagentFileVersions = Object.fromEntries(seedEdits.map((edit) => [edit.path, edit.content]));
    const changed = diffReturnedFiles(originState, sceneState, seedEdits.length > 0 ? seedState : originState);
    const at = new Date().toISOString();
    const edits: ReagentUserFileEdit[] = Object.entries(changed).map(([path, content]) => ({
      path,
      content,
      afterMessageId: args.returnMessageId,
      at,
    }));
    const sceneQuestions = readReagentQuestions(sceneMeta);
    if (edits.length > 0 || sceneQuestions.length > 0) {
      await chats.patchMetadata(args.originChatId, (current) => {
        const patch: Record<string, unknown> = {};
        if (edits.length > 0) patch[REAGENT_USER_EDITS_METADATA_KEY] = [...readReagentUserFileEdits(current), ...edits];
        if (sceneQuestions.length > 0) {
          const known = readReagentQuestions(current);
          const ids = new Set(known.map((entry) => entry.id));
          patch[REAGENT_QUESTIONS_METADATA_KEY] = [
            ...known,
            ...sceneQuestions.filter((entry) => !ids.has(entry.id)),
          ].slice(-REAGENT_QUESTION_HISTORY);
        }
        return patch;
      });
    }
    if (edits.length > 0) {
      await materializeWorkspace(args.db, args.originChatId, { unlessHeld: true });
      result.files = Object.keys(changed);
    }
  } catch (err) {
    logger.warn(err, "[scene] Could not return the REagent workspace from scene %s", args.sceneChatId);
  }
  return result;
}
