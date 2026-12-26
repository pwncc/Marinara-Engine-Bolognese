// ──────────────────────────────────────────────
// The tracker follows the transcript
// ──────────────────────────────────────────────
// What the tracker shows belongs to the last reply on screen. Deleting a message, restoring one,
// changing a swipe or a reply that finished without touching the tracker all move that reply, and
// the server then answers with a different row. The stored state is read again whenever the message
// list has been fetched again or a generation ends, so none of them needs a page reload.
import { useEffect, useRef } from "react";
import { useIsFetching } from "@tanstack/react-query";
import type { GameState } from "@marinara-engine/shared";
import { api } from "../lib/api-client";
import { useChatStore } from "../stores/chat.store";
import { useGameStateStore } from "../stores/game-state.store";
import { chatKeys } from "./use-chats";

const running = new Map<string, Promise<void>>();
const again = new Set<string>();

async function readGameState(chatId: string) {
  // An edit still waiting to be saved would be overwritten by the row as it was before it.
  const flushPatch = useGameStateStore.getState().flushPatch;
  if (flushPatch) {
    try {
      await flushPatch();
    } catch {
      return;
    }
  }
  try {
    const state = await api.get<GameState | null>(`/chats/${chatId}/game-state`);
    if (useChatStore.getState().activeChatId !== chatId) return;
    // A reply being written patches the store as it goes; its end reads the row again.
    if (useChatStore.getState().abortControllers.has(chatId)) return;
    useGameStateStore.getState().setGameState(state ?? null);
  } catch {
    // The tracker keeps what it shows; the next change to the transcript reads it again.
  }
}

/** Read the chat's tracker state again. A call made while one is running reads once more after it. */
export function refreshGameStateForChat(chatId: string): Promise<void> {
  const current = running.get(chatId);
  if (current) {
    again.add(chatId);
    return current;
  }
  const run = (async () => {
    do {
      again.delete(chatId);
      await readGameState(chatId);
    } while (again.has(chatId));
  })().finally(() => running.delete(chatId));
  running.set(chatId, run);
  return run;
}

/**
 * True unless the tracker holds another chat's state (its own loaders read this chat's first). An
 * empty tracker is read too: a conversation gets its status rows with its first reply.
 */
function showsGameState(chatId: string) {
  const current = useGameStateStore.getState().current;
  return current === null || current.chatId === chatId;
}

export function useGameStateFollowsTranscript(chatId: string | null, enabled = true) {
  const fetchingMessages = useIsFetching({ queryKey: chatKeys.messages(chatId ?? "") });
  const generating = useChatStore((state) => (chatId ? state.abortControllers.has(chatId) : false));
  // Opening a chat whose messages are still cached fetches nothing, and with agents off no tracker is
  // mounted to load its own state.
  useEffect(() => {
    if (!chatId || !enabled || useGameStateStore.getState().current?.chatId === chatId) return;
    void refreshGameStateForChat(chatId);
  }, [chatId, enabled]);
  const wasFetching = useRef(fetchingMessages);
  const wasGenerating = useRef(generating);
  useEffect(() => {
    const settled = wasFetching.current > 0 && fetchingMessages === 0;
    const finished = wasGenerating.current && !generating;
    wasFetching.current = fetchingMessages;
    wasGenerating.current = generating;
    if (!chatId || !enabled || generating || !(settled || finished) || !showsGameState(chatId)) return;
    void refreshGameStateForChat(chatId);
  }, [chatId, enabled, fetchingMessages, generating]);
}
