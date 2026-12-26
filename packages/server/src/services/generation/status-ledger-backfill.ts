// Fork: the present-characters rows a chat shows as its status ledger. Old chats kept a body/mood map in metadata,
// which the first tracker read turns into snapshots; Conversation chats get a row for every member from the start.
import { buildPresentCharacterUpdate, withDefaultStatusFields } from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { parseExportMetadata } from "../chats/chat-export.js";
import { parseChatMetadata, parseSnapshotJson, type ChatsStorage } from "../chats/chat-records.js";
import { createCharactersStorage } from "../storage/characters.storage.js";
import { createGameStateStorage } from "../storage/game-state.storage.js";

type SnapshotRow = Awaited<ReturnType<ReturnType<typeof createGameStateStorage>["getLatest"]>>;
type Anchor = { messageId: string; swipeIndex: number } | null;

export function createStatusLedgerBackfill(db: DB, storage: ChatsStorage) {
  // Chats from before the tracker merge kept a body/mood map in metadata, plus a full
  // copy of that map on every swipe that changed it. The first tracker read turns each of
  // those per-swipe copies into a committed snapshot (so swiping back through old replies
  // still shows the state as it was), seeds the live map at the visible anchor, and clears
  // the legacy key. Chats that already have tracker snapshots get the legacy fields merged in.
  const legacyStatusRows = async (
    legacy: Record<string, unknown>,
    characters: ReturnType<typeof createCharactersStorage>,
    nameCache: Map<string, { name: string; avatarPath: string | null } | null>,
  ) => {
    const rows: Record<string, unknown>[] = [];
    for (const [characterId, status] of Object.entries(legacy)) {
      if (!status || typeof status !== "object") continue;
      let card = nameCache.get(characterId);
      if (card === undefined) {
        const row = await characters.getById(characterId);
        const data = row ? (parseExportMetadata(row.data) as { name?: unknown }) : null;
        card = typeof data?.name === "string" ? { name: data.name, avatarPath: row?.avatarPath ?? null } : null;
        nameCache.set(characterId, card);
      }
      if (!card) continue;
      const update = buildPresentCharacterUpdate(characterId, card.name, status as Record<string, unknown>);
      rows.push(
        withDefaultStatusFields({
          emoji: "",
          appearance: null,
          outfit: null,
          thoughts: null,
          customFields: {},
          stats: [],
          mood: "",
          avatarPath: card.avatarPath,
          ...(update ?? { characterId, name: card.name }),
        }),
      );
    }
    return rows;
  };

  const readLegacyStatusMap = (value: unknown): Record<string, unknown> | null => {
    const parsed = parseExportMetadata(value) as Record<string, unknown>;
    const legacy = parsed.convoCharacterStatus;
    return legacy && typeof legacy === "object" && !Array.isArray(legacy) && Object.keys(legacy).length > 0
      ? (legacy as Record<string, unknown>)
      : null;
  };

  // Every swipe that carried a status copy becomes that swipe's committed snapshot, and the
  // copy is removed from the swipe so this runs once per message. Older saves kept the copy on
  // the message row only, so the active swipe also reads it from there.
  // ponytail: one scan per chat per server run. Nothing writes the legacy copies any more, so a
  // scanned chat has none left; without this every tracker read re-read every swipe of the chat.
  const legacyStatusScanned = new Set<string>();
  const migrateLegacyMessageSnapshots = async (
    chatId: string,
    messages: Awaited<ReturnType<ChatsStorage["listMessages"]>>,
  ) => {
    if (legacyStatusScanned.has(chatId)) return 0;
    const gameStateStore = createGameStateStorage(db);
    const characters = createCharactersStorage(db);
    const nameCache = new Map<string, { name: string; avatarPath: string | null } | null>();
    let snapshots = 0;
    const replies = messages.filter((message) => message.role === "assistant");
    const swipesByMessage = await storage.getSwipesByMessageId(replies.map((message) => message.id));
    for (const message of replies) {
      const messageCopy = readLegacyStatusMap(message.extra);
      const swipes = swipesByMessage.get(message.id) ?? [];
      const active = message.activeSwipeIndex ?? 0;
      const sources = swipes.length
        ? swipes.map((swipe) => ({
            index: swipe.index,
            legacy: readLegacyStatusMap(swipe.extra) ?? (swipe.index === active ? messageCopy : null),
          }))
        : [{ index: active, legacy: messageCopy }];
      if (!messageCopy && sources.every((source) => !source.legacy)) continue;
      for (const source of sources) {
        if (!source.legacy) continue;
        const existing = await gameStateStore.getByChatAndMessage(chatId, message.id, source.index);
        if (!existing) {
          const rows = await legacyStatusRows(source.legacy, characters, nameCache);
          if (rows.length > 0) {
            await gameStateStore.create({
              chatId,
              messageId: message.id,
              swipeIndex: source.index,
              date: null,
              time: null,
              location: null,
              weather: null,
              temperature: null,
              presentCharacters: rows as never,
              recentEvents: [],
              playerStats: null,
              personaStats: null,
              committed: true,
            });
            snapshots += 1;
          }
        }
        await storage.updateMessageExtraForSwipe(message.id, source.index, { convoCharacterStatus: null });
      }
      if (messageCopy && !sources.some((source) => source.index === active)) {
        await storage.updateMessageExtra(message.id, { convoCharacterStatus: null });
      }
    }
    legacyStatusScanned.add(chatId);
    return snapshots;
  };

  const migrateLegacyCharacterStatus = async (
    chatId: string,
    visibleAnchor: { messageId: string; swipeIndex: number } | null,
  ) => {
    const chat = await storage.getById(chatId);
    if (!chat || !visibleAnchor) return null;
    const metadata = parseChatMetadata(chat.metadata) as Record<string, unknown>;
    const liveLegacy = readLegacyStatusMap(metadata);
    if (!liveLegacy) return null;
    const gameStateStore = createGameStateStorage(db);
    const characters = createCharactersStorage(db);
    const nameCache = new Map<string, { name: string; avatarPath: string | null } | null>();
    const emptyScene = { date: null, time: null, location: null, weather: null, temperature: null };
    let snapshots = await migrateLegacyMessageSnapshots(chatId, await storage.listMessages(chatId));
    // The live map is what the chat shows now; make sure the visible anchor carries it.
    const existingAnchor = await gameStateStore.getByChatAndMessage(
      chatId,
      visibleAnchor.messageId,
      visibleAnchor.swipeIndex,
    );
    if (!existingAnchor) {
      const rows = await legacyStatusRows(liveLegacy, characters, nameCache);
      if (rows.length > 0) {
        await gameStateStore.create({
          chatId,
          messageId: visibleAnchor.messageId,
          swipeIndex: visibleAnchor.swipeIndex,
          ...emptyScene,
          presentCharacters: rows as never,
          recentEvents: [],
          playerStats: null,
          personaStats: null,
          committed: true,
        });
        snapshots += 1;
      }
    }
    await storage.patchMetadata(chatId, { convoCharacterStatus: null });
    logger.info("[chats] Migrated legacy character status for chat %s (%d snapshots)", chatId, snapshots);
    return gameStateStore.getByChatAndMessage(chatId, visibleAnchor.messageId, visibleAnchor.swipeIndex);
  };

  // A chat that already had tracker snapshots (roleplay with trackers on) keeps them and
  // gains the legacy fields on matching rows; the legacy key is cleared either way.
  const mergeLegacyStatusIntoSnapshot = async (
    chatId: string,
    rawRow: Awaited<ReturnType<ReturnType<typeof createGameStateStorage>["getLatest"]>>,
  ) => {
    if (!rawRow) return rawRow;
    const chat = await storage.getById(chatId);
    if (!chat) return rawRow;
    const liveLegacy = readLegacyStatusMap(parseChatMetadata(chat.metadata));
    if (!liveLegacy) return rawRow;
    const gameStateStore = createGameStateStorage(db);
    const characters = createCharactersStorage(db);
    const legacyRows = await legacyStatusRows(liveLegacy, characters, new Map());
    const existing: Record<string, unknown>[] = parseSnapshotJson(rawRow.presentCharacters, []);
    const byId = new Map(legacyRows.map((row) => [row.characterId as string, row]));
    const merged = existing.map((row) => {
      const legacy = typeof row.characterId === "string" ? byId.get(row.characterId) : undefined;
      if (!legacy) return row;
      byId.delete(row.characterId as string);
      const { characterId: _id, name: _name, emoji: _emoji, avatarPath: _avatar, ...fields } = legacy;
      return { ...row, ...fields, mood: (legacy.mood as string) || (row.mood as string) || "" };
    });
    const presentCharacters = [...merged, ...byId.values()] as never;
    await gameStateStore.updateByMessage(rawRow.messageId, rawRow.swipeIndex, chatId, { presentCharacters });
    await storage.patchMetadata(chatId, { convoCharacterStatus: null });
    logger.info("[chats] Merged legacy character status into tracker rows for chat %s", chatId);
    return gameStateStore.getByChatAndMessage(chatId, rawRow.messageId, rawRow.swipeIndex);
  };

  // Conversation chats show every chat character on the status strip from the start, with
  // the standard meters, the way the old body/mood ledger did. Rows the tracker agent, the
  // status tool or the user already wrote are left alone.
  const ensureConversationStatusRows = async (
    chatId: string,
    visibleAnchor: { messageId: string; swipeIndex: number } | null,
    rawRow: Awaited<ReturnType<ReturnType<typeof createGameStateStorage>["getLatest"]>>,
  ) => {
    const chat = await storage.getById(chatId);
    if (!chat || chat.mode !== "conversation" || !visibleAnchor) return rawRow;
    const characterIds = parseSnapshotJson<unknown>(chat.characterIds, []);
    if (!Array.isArray(characterIds)) return rawRow;
    if (characterIds.length === 0) return rawRow;
    const existing: Record<string, unknown>[] = rawRow ? parseSnapshotJson(rawRow.presentCharacters, []) : [];
    const have = new Set(existing.map((row) => (typeof row.characterId === "string" ? row.characterId : "")));
    const characters = createCharactersStorage(db);
    const added: Record<string, unknown>[] = [];
    for (const characterId of characterIds) {
      if (have.has(characterId)) continue;
      const row = await characters.getById(characterId);
      const data = row ? (parseExportMetadata(row.data) as { name?: unknown }) : null;
      const name = typeof data?.name === "string" ? data.name : "";
      if (!name) continue;
      added.push(
        withDefaultStatusFields({
          characterId,
          name,
          emoji: "",
          mood: "",
          appearance: null,
          outfit: null,
          thoughts: null,
          customFields: {},
          stats: [],
          avatarPath: row?.avatarPath ?? null,
        }),
      );
    }
    // Rows that predate the standard meters (or came from the tracker agent) get them too.
    const cardIds = new Set(characterIds.filter((id): id is string => typeof id === "string"));
    const backfilled = existing.map((row) =>
      typeof row.characterId === "string" && cardIds.has(row.characterId)
        ? (withDefaultStatusFields(row as never) as Record<string, unknown>)
        : row,
    );
    const changed = added.length > 0 || JSON.stringify(backfilled) !== JSON.stringify(existing);
    if (!changed) return rawRow;
    const gameStateStore = createGameStateStorage(db);
    const presentCharacters = [...backfilled, ...added] as never;
    if (rawRow) {
      await gameStateStore.updateByMessage(rawRow.messageId, rawRow.swipeIndex, chatId, { presentCharacters });
      return gameStateStore.getByChatAndMessage(chatId, rawRow.messageId, rawRow.swipeIndex);
    }
    await gameStateStore.create({
      chatId,
      messageId: visibleAnchor.messageId,
      swipeIndex: visibleAnchor.swipeIndex,
      date: null,
      time: null,
      location: null,
      weather: null,
      temperature: null,
      presentCharacters,
      recentEvents: [],
      playerStats: null,
      personaStats: null,
      committed: true,
    });
    return gameStateStore.getByChatAndMessage(chatId, visibleAnchor.messageId, visibleAnchor.swipeIndex);
  };

  /** The row a tracker read shows: `currentRow` with any legacy status merged in and the missing members added. */
  const complete = async (chatId: string, visibleAnchor: Anchor, currentRow: SnapshotRow) =>
    ensureConversationStatusRows(
      chatId,
      visibleAnchor,
      currentRow
        ? await mergeLegacyStatusIntoSnapshot(chatId, currentRow)
        : await migrateLegacyCharacterStatus(chatId, visibleAnchor),
    );

  return { migrateLegacyMessageSnapshots, complete };
}
