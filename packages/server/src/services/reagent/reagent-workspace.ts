// ──────────────────────────────────────────────
// REagent workspace: one folder per chat, journaled on the transcript.
//
// The model's file writes are recorded as after-images on the swipe that made
// them. The folder on disk is only ever a projection of the visible transcript
// (plus the user's own anchored edits), rebuilt before every generation and
// before the memory file is shown or edited. That is what makes a swipe, a
// regenerate, a delete or a trash restore revert the workspace for free: there
// is no undo log to keep in step, the transcript already is one.
//
// Files a shell command creates are not journaled. They stay on disk until
// something overwrites them; commands are commands.
// ──────────────────────────────────────────────

import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  REAGENT_CHARACTER_NOTES_DIR,
  REAGENT_MEMORY_FILE,
  REAGENT_SIMULATION_FILE,
  parseReagentSimulation,
  readReagentUserFileEdits,
  type ReagentFileVersions,
  type ReagentSettings,
  type ReagentUserFileEdit,
} from "@marinara-engine/shared";
import { getDataDir } from "../../config/runtime-config.js";
import { logger } from "../../lib/logger.js";
import type { DB } from "../../db/connection.js";
import { createChatsStorage } from "../storage/chats.storage.js";

/** Largest text file the model may write or read as text. */
export const REAGENT_MAX_TEXT_FILE_BYTES = 256 * 1024;
/** Largest image the model may look at. */
export const REAGENT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Largest video the model may look at. */
export const REAGENT_MAX_VIDEO_BYTES = 60 * 1024 * 1024;
/** Combined after-image bytes one swipe may journal. */
export const REAGENT_MAX_SWIPE_JOURNAL_BYTES = 1024 * 1024;

export const REAGENT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp"]);
export const REAGENT_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv"]);

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
};

export function reagentRootDir() {
  return resolve(getDataDir(), "reagent");
}

export function reagentWorkspaceDir(chatId: string) {
  // Chat ids are nanoids; keep the path safe even if one ever is not.
  return resolve(reagentRootDir(), chatId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

/** Every path the journal has ever materialized for a chat, kept beside its workspace. */
function reagentManifestPath(chatId: string) {
  return `${reagentWorkspaceDir(chatId)}.materialized.json`;
}

async function readManifest(chatId: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(reagentManifestPath(chatId), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

const manifestWrites = new Map<string, Promise<void>>();

/** Record a path the journal is about to own, one write at a time per chat. */
export function rememberMaterializedPath(chatId: string, relPath: string): Promise<void> {
  const next = (manifestWrites.get(chatId) ?? Promise.resolve()).then(async () => {
    const known = await readManifest(chatId);
    if (known.includes(relPath)) return;
    await writeFile(reagentManifestPath(chatId), JSON.stringify([...known, relPath].sort()), "utf8").catch((error) =>
      logger.warn(error, "[reagent] Could not record %s for chat %s", relPath, chatId),
    );
  });
  manifestWrites.set(chatId, next);
  return next;
}

// ── Holds ──
// While a reply is being written its tools write files as they go, and the journal only lands on
// the message afterwards. A materialize from a workspace read in that window would rewrite the
// folder from the transcript and quietly undo the tool's writes, so reads wait it out instead.

const holds = new Map<string, number>();

/** Mark a chat's workspace as in use by a generation; call the result to release it. */
export function holdReagentWorkspace(chatId: string): () => void {
  holds.set(chatId, (holds.get(chatId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (holds.get(chatId) ?? 1) - 1;
    if (count > 0) holds.set(chatId, count);
    else holds.delete(chatId);
  };
}

export function isReagentWorkspaceHeld(chatId: string): boolean {
  return (holds.get(chatId) ?? 0) > 0;
}

/** A branch takes its source's workspace with it; the next materialize folds it to the copied transcript. */
export async function copyReagentWorkspace(sourceChatId: string, targetChatId: string) {
  const sourceDir = reagentWorkspaceDir(sourceChatId);
  if (!existsSync(sourceDir)) return;
  await cp(sourceDir, reagentWorkspaceDir(targetChatId), { recursive: true, force: true });
  const manifest = await readManifest(sourceChatId);
  if (manifest.length) await writeFile(reagentManifestPath(targetChatId), JSON.stringify(manifest), "utf8");
}

export async function ensureWorkspaceDir(chatId: string) {
  const dir = reagentWorkspaceDir(chatId);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Workspace-relative, forward-slash path, or null when the path escapes the workspace. */
export function toWorkspaceRelative(workspaceDir: string, absolutePath: string): string | null {
  const rel = relative(workspaceDir, absolutePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return rel === "" ? "" : null;
  return rel.split(sep).join("/");
}

function isInside(root: string, target: string) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface ResolvedReagentPath {
  absolute: string;
  /** Set when the path lives inside the chat workspace (and is therefore journaled). */
  workspaceRelative: string | null;
}

/**
 * Resolve a model-supplied path. Relative paths are workspace-relative; absolute
 * paths are allowed for reading anywhere on the machine unless reads are
 * restricted, and for writing only inside the workspace or a configured root.
 */
export function resolveReagentPath(
  input: string,
  options: { workspaceDir: string; settings: ReagentSettings; forWrite: boolean },
): ResolvedReagentPath {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("A path is required.");
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(options.workspaceDir, raw);
  const workspaceRelative = isInside(options.workspaceDir, absolute)
    ? toWorkspaceRelative(options.workspaceDir, absolute)
    : null;
  if (workspaceRelative !== null) return { absolute, workspaceRelative };
  if (options.forWrite) {
    const allowed = options.settings.writableRoots.some((root) => root.trim() && isInside(resolve(root), absolute));
    if (!allowed) {
      throw new Error(
        `Writes are only allowed inside the workspace (${options.workspaceDir})${
          options.settings.writableRoots.length ? ` or ${options.settings.writableRoots.join(", ")}` : ""
        }.`,
      );
    }
  } else if (options.settings.restrictReadsToWorkspace) {
    throw new Error(`Reads are restricted to the workspace (${options.workspaceDir}).`);
  }
  return { absolute, workspaceRelative: null };
}

export function classifyFileKind(path: string): "image" | "video" | "text" {
  const ext = extname(path).toLowerCase();
  if (REAGENT_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (REAGENT_VIDEO_EXTENSIONS.has(ext)) return "video";
  return "text";
}

export function videoMimeType(path: string) {
  return VIDEO_MIME_BY_EXT[extname(path).toLowerCase()] ?? "video/mp4";
}

/** Text files only: anything with a NUL byte in its head is treated as binary. */
export function looksBinary(buffer: Buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, 8000));
  return head.includes(0);
}

// ── Journal folding ──

type TranscriptRow = {
  id: string;
  extra: unknown;
  role?: string | null;
  createdAt?: string | null;
  activeSwipeIndex?: number | null;
};

function parseExtra(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function readReagentFiles(extra: unknown): ReagentFileVersions {
  const raw = parseExtra(extra).reagentFiles;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: ReagentFileVersions = {};
  for (const [path, content] of Object.entries(raw as Record<string, unknown>)) {
    if (content === null || typeof content === "string") out[path] = content;
  }
  return out;
}

/**
 * The workspace as the visible transcript leaves it: each message's after-images
 * in order, with the user's own edits applied right after the message they are
 * anchored to. An edit whose message is gone (deleted, or a branch made before
 * this fix kept the source chat's id) is placed by its time among the messages
 * that remain; one without a time applies last.
 */
export function foldWorkspaceState(
  messages: TranscriptRow[],
  userEdits: ReagentUserFileEdit[],
  options: { beforeMessageId?: string | null } = {},
): ReagentFileVersions {
  const state: ReagentFileVersions = {};
  const visibleIds = new Set(messages.map((message) => message.id));
  const shownSwipe = new Map(messages.map((message) => [message.id, message.activeSwipeIndex ?? 0]));
  const editsByAnchor = new Map<string | null, ReagentUserFileEdit[]>();
  const orphaned: ReagentUserFileEdit[] = [];
  const anchorByTime = (edit: ReagentUserFileEdit): string | null | undefined => {
    const at = Date.parse(edit.at ?? "");
    if (Number.isNaN(at)) return undefined;
    let anchor: string | null = null;
    for (const message of messages) {
      const createdAt = Date.parse(message.createdAt ?? "");
      if (!Number.isNaN(createdAt) && createdAt <= at) anchor = message.id;
    }
    return anchor;
  };
  for (const edit of userEdits) {
    // An edit of a file its reply wrote goes with that swipe: it waits while another swipe is
    // shown, and it is gone with the reply when the reply is deleted (and back if it is restored).
    if (
      edit.afterMessageId !== null &&
      typeof edit.afterSwipeIndex === "number" &&
      shownSwipe.get(edit.afterMessageId) !== edit.afterSwipeIndex
    ) {
      continue;
    }
    const anchor =
      edit.afterMessageId === null || visibleIds.has(edit.afterMessageId) ? edit.afterMessageId : anchorByTime(edit);
    if (anchor === undefined) {
      orphaned.push(edit);
      continue;
    }
    const list = editsByAnchor.get(anchor) ?? [];
    list.push(edit);
    editsByAnchor.set(anchor, list);
  }
  const apply = (versions: ReagentFileVersions | ReagentUserFileEdit[]) => {
    if (Array.isArray(versions)) {
      for (const edit of versions) state[edit.path] = edit.content;
    } else {
      for (const [path, content] of Object.entries(versions)) state[path] = content;
    }
  };
  apply(editsByAnchor.get(null) ?? []);
  for (const message of messages) {
    if (options.beforeMessageId && message.id === options.beforeMessageId) break;
    apply(readReagentFiles(message.extra));
    apply(editsByAnchor.get(message.id) ?? []);
  }
  apply(orphaned);
  return state;
}

async function writeWorkspaceFile(workspaceDir: string, relPath: string, content: string | null) {
  const absolute = resolve(workspaceDir, relPath);
  if (!isInside(workspaceDir, absolute)) return;
  if (content === null) {
    await rm(absolute, { force: true });
    return;
  }
  await mkdir(dirname(absolute), { recursive: true });
  let current: string | null = null;
  try {
    current = await readFile(absolute, "utf8");
  } catch {
    /* new file */
  }
  if (current !== content) await writeFile(absolute, content, "utf8");
}

/**
 * Bring the on-disk workspace in line with the transcript. `beforeMessageId`
 * projects the state before that message, which is what a regenerate needs.
 */
export async function materializeWorkspace(
  db: DB,
  chatId: string,
  options: {
    beforeMessageId?: string | null;
    messages?: TranscriptRow[];
    chatMetadata?: Record<string, unknown>;
    /** Leave the folder alone while a generation holds it (the fold is still returned). */
    unlessHeld?: boolean;
  } = {},
) {
  const chats = createChatsStorage(db);
  const workspaceDir = await ensureWorkspaceDir(chatId);
  const messages = options.messages ?? (await chats.listMessages(chatId));
  const metadata = options.chatMetadata ?? parseExtra((await chats.getById(chatId))?.metadata);
  const userEdits: ReagentUserFileEdit[] = readReagentUserFileEdits(metadata);
  const state = foldWorkspaceState(messages, userEdits, { beforeMessageId: options.beforeMessageId });
  if (options.unlessHeld && isReagentWorkspaceHeld(chatId)) return { workspaceDir, state, held: true as const };
  // A file the journal wrote earlier but the fold no longer has (first created by a swipe that is
  // not shown, or by the reply being regenerated) must go, or the old swipe's notes outlive it.
  // Files the journal never wrote (shell output) are left alone.
  // The paths the full transcript journals count as known too, so the reply being regenerated
  // loses its files even before the manifest has seen them.
  const known = [
    ...new Set([...(await readManifest(chatId)), ...Object.keys(foldWorkspaceState(messages, userEdits))]),
  ];
  for (const relPath of known) if (!(relPath in state)) state[relPath] = null;
  for (const [relPath, content] of Object.entries(state)) {
    try {
      await writeWorkspaceFile(workspaceDir, relPath, content);
    } catch (error) {
      logger.warn(error, "[reagent] Could not materialize %s for chat %s", relPath, chatId);
    }
  }
  const manifest = [...new Set([...known, ...Object.keys(state)])].sort();
  if (manifest.length !== known.length) {
    await writeFile(reagentManifestPath(chatId), JSON.stringify(manifest), "utf8").catch((error) =>
      logger.warn(error, "[reagent] Could not record materialized files for chat %s", chatId),
    );
  }
  return { workspaceDir, state, held: false as const };
}

/**
 * Where a hand edit made now belongs. A file the newest reply wrote is edited as part of that swipe
 * of the reply. Any other file is edited before that reply, so the edit survives a swipe or a
 * regeneration of it and the regenerated reply is written with the edit in view.
 */
export function anchorForUserEdit(
  messages: TranscriptRow[],
  path: string,
): Pick<ReagentUserFileEdit, "afterMessageId" | "afterSwipeIndex"> {
  const last = messages.at(-1);
  if (!last) return { afterMessageId: null };
  if (path in readReagentFiles(last.extra)) {
    return { afterMessageId: last.id, afterSwipeIndex: last.activeSwipeIndex ?? 0 };
  }
  // Only a reply is swiped or regenerated; an edit after anything else stays where it was made.
  return { afterMessageId: last.role === "assistant" ? (messages.at(-2)?.id ?? null) : last.id };
}

/** The same anchor: two edits of one file there, where the later replaces the earlier. */
export function sameUserEditAnchor(a: ReagentUserFileEdit, b: ReagentUserFileEdit) {
  return a.path === b.path && a.afterMessageId === b.afterMessageId && a.afterSwipeIndex === b.afterSwipeIndex;
}

/**
 * Follow a removed swipe: its own edits go with it and the swipes above it move down one, the way
 * their indexes do.
 */
export function userEditsAfterSwipeRemoval(
  edits: ReagentUserFileEdit[],
  messageId: string,
  removedIndex: number,
): ReagentUserFileEdit[] {
  return edits.flatMap((edit) => {
    if (edit.afterMessageId !== messageId || typeof edit.afterSwipeIndex !== "number") return [edit];
    if (edit.afterSwipeIndex === removedIndex) return [];
    return [edit.afterSwipeIndex > removedIndex ? { ...edit, afterSwipeIndex: edit.afterSwipeIndex - 1 } : edit];
  });
}

/** A workspace text file, clipped to the text limit; missing files read as empty. */
export async function readWorkspaceText(workspaceDir: string, relPath: string): Promise<string> {
  try {
    const content = await readFile(join(workspaceDir, relPath), "utf8");
    return content.length > REAGENT_MAX_TEXT_FILE_BYTES ? content.slice(0, REAGENT_MAX_TEXT_FILE_BYTES) : content;
  } catch {
    return "";
  }
}

export function readWorkspaceMemory(workspaceDir: string): Promise<string> {
  return readWorkspaceText(workspaceDir, REAGENT_MEMORY_FILE);
}

/** Everything the prompt block shows from the workspace: notes, the simulation ledger and which dossiers exist. */
export async function readReagentPromptState(workspaceDir: string) {
  const [memory, simulation, dossiers] = await Promise.all([
    readWorkspaceMemory(workspaceDir),
    readWorkspaceText(workspaceDir, REAGENT_SIMULATION_FILE),
    listDirectory(join(workspaceDir, REAGENT_CHARACTER_NOTES_DIR), 100).catch(() => [] as WorkspaceListing[]),
  ]);
  return {
    memory,
    simulation: parseReagentSimulation(simulation),
    characterNotes: dossiers
      .filter((entry) => entry.kind === "file" && entry.path.endsWith(".md"))
      .map((entry) => entry.path),
  };
}

export interface WorkspaceListing {
  path: string;
  kind: "file" | "dir";
  bytes: number;
  modifiedAt: string;
}

export async function listDirectory(absoluteDir: string, limit = 400): Promise<WorkspaceListing[]> {
  if (!existsSync(absoluteDir)) return [];
  const entries = await readdir(absoluteDir, { withFileTypes: true });
  const out: WorkspaceListing[] = [];
  for (const entry of entries.slice(0, limit)) {
    const full = join(absoluteDir, entry.name);
    try {
      const info = await stat(full);
      out.push({
        path: entry.name,
        kind: entry.isDirectory() ? "dir" : "file",
        bytes: entry.isDirectory() ? 0 : info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    } catch {
      /* vanished between readdir and stat */
    }
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === "dir" ? -1 : 1));
}

export function displayName(path: string) {
  return basename(path);
}
