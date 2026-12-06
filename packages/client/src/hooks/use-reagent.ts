import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useIsFetching, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api-client";
import { useChatStore } from "../stores/chat.store";
import { chatKeys } from "./use-chats";

export interface ReagentWorkspaceInfo {
  workspaceDir: string;
  memory: string;
  /** The simulation ledger file as text. */
  simulation: string;
  files: Array<{ path: string; kind: "file" | "dir"; bytes: number; modifiedAt: string }>;
  dossiers: Array<{ path: string; name: string; content: string }>;
}

export const reagentKeys = {
  workspace: (chatId: string) => ["reagent", "workspace", chatId] as const,
};

export function useReagentWorkspace(chatId: string | null, enabled = true) {
  const qc = useQueryClient();
  // The workspace is a fold of the transcript, so it changes whenever the messages do: after a reply,
  // a swipe, a delete, a restore. Re-read it each time the message list has been fetched again.
  const fetchingMessages = useIsFetching({ queryKey: chatKeys.messages(chatId ?? "") });
  const wasFetching = useRef(fetchingMessages);
  useEffect(() => {
    if (wasFetching.current > 0 && fetchingMessages === 0 && chatId) {
      void qc.invalidateQueries({ queryKey: reagentKeys.workspace(chatId) });
    }
    wasFetching.current = fetchingMessages;
  }, [chatId, fetchingMessages, qc]);
  return useQuery({
    queryKey: reagentKeys.workspace(chatId ?? ""),
    queryFn: () => api.get<ReagentWorkspaceInfo>(`/reagent/${chatId}/workspace`),
    enabled: !!chatId && enabled,
    staleTime: 0,
    refetchOnMount: "always",
  });
}

/** Save (or, with null content, remove) a hand-editable workspace file: memory.md or a dossier. */
export function useUpdateReagentFile(chatId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { path: string; content: string | null }) =>
      api.put<{ path: string; content: string | null }>(`/reagent/${chatId}/file`, input),
    onSuccess: () => {
      if (chatId) qc.invalidateQueries({ queryKey: reagentKeys.workspace(chatId) });
    },
  });
}

const PENDING_POLL_MS = 4_000;

/**
 * The questions or shell approvals a reply is waiting on. They arrive on the reply's stream, but
 * the reply keeps being written when the stream is gone (a reload, a phone that slept), so the
 * server's own list is read as well: when the chat opens, while it generates, and once it ends,
 * which also clears a request the server has already given up on.
 */
export function useReagentPendingRequests<T extends { id: string }>(
  kind: "questions" | "approvals",
  eventName: string,
): [T[], Dispatch<SetStateAction<T[]>>] {
  const chatId = useChatStore((state) => state.activeChatId);
  const generating = useChatStore((state) => (chatId ? state.abortControllers.has(chatId) : false));
  const [queue, setQueue] = useState<T[]>([]);

  useEffect(() => {
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<T>).detail;
      if (!detail?.id) return;
      setQueue((current) => (current.some((entry) => entry.id === detail.id) ? current : [...current, detail]));
    };
    window.addEventListener(eventName, handle);
    return () => window.removeEventListener(eventName, handle);
  }, [eventName]);

  useEffect(() => {
    if (!chatId) return;
    let cancelled = false;
    const read = async () => {
      try {
        const pending = await api.get<T[]>(`/reagent/${chatId}/${kind}`);
        if (cancelled || !Array.isArray(pending)) return;
        // The server's list is the truth for this chat: add what the stream missed, drop what is no longer waiting.
        setQueue((current) => {
          const waiting = new Set(pending.map((entry) => entry.id));
          const kept = current.filter((entry) => waiting.has(entry.id));
          const known = new Set(kept.map((entry) => entry.id));
          const next = [...kept, ...pending.filter((entry) => !known.has(entry.id))];
          return next.length === current.length && next.every((entry, index) => entry === current[index])
            ? current
            : next;
        });
      } catch {
        // The stream still delivers requests; the next read tries again.
      }
    };
    void read();
    if (!generating) return () => void (cancelled = true);
    const timer = setInterval(() => void read(), PENDING_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [chatId, generating, kind]);

  return [queue, setQueue];
}

/** Answer a question the character asked while reasoning; null skips it. */
export function respondToReagentQuestion(id: string, answer: string | null) {
  return api.post<{ ok: boolean }>(`/reagent/questions/${id}`, { answer });
}

export function respondToReagentApproval(id: string, decision: "approved" | "denied") {
  return api.post<{ ok: boolean }>(`/reagent/approvals/${id}`, { decision });
}
