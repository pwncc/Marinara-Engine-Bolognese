// ──────────────────────────────────────────────
// Routes: REagent workspace and approvals
// ──────────────────────────────────────────────

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  REAGENT_CHARACTER_NOTES_DIR,
  REAGENT_MEMORY_FILE,
  REAGENT_SIMULATION_FILE,
  readReagentUserFileEdits,
  type ReagentUserFileEdit,
} from "@marinara-engine/shared";
import { createChatsStorage } from "../services/storage/chats.storage.js";
import {
  listPendingApprovals,
  listPendingQuestions,
  resolveApproval,
  resolveQuestion,
} from "../services/reagent/reagent-approvals.js";
import {
  REAGENT_MAX_TEXT_FILE_BYTES,
  anchorForUserEdit,
  isReagentWorkspaceHeld,
  listDirectory,
  materializeWorkspace,
  readWorkspaceMemory,
  readWorkspaceText,
  sameUserEditAnchor,
} from "../services/reagent/reagent-workspace.js";

import { loadReagentImageLimits, saveReagentImageLimits } from "../services/reagent/reagent-images.js";

const memoryBodySchema = z.object({ content: z.string().max(REAGENT_MAX_TEXT_FILE_BYTES) });
/** The files the user may edit by hand: the memory file and the dossiers. Null content removes the file. */
const USER_EDITABLE_PATH = /^(memory\.md|simulation\.json|characters\/[\p{L}\p{N}-]{1,60}\.md)$/u;
const fileBodySchema = z.object({
  path: z.string().regex(USER_EDITABLE_PATH),
  content: z.string().max(REAGENT_MAX_TEXT_FILE_BYTES).nullable(),
});
const decisionBodySchema = z.object({ decision: z.enum(["approved", "denied"]) });
const answerBodySchema = z.object({ answer: z.string().max(4000).nullable() });

function parseMetadata(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export async function reagentRoutes(app: FastifyInstance) {
  const chats = createChatsStorage(app.db);

  app.get("/image-limits", async () => loadReagentImageLimits(app.db));
  app.put("/image-limits", async (req) => saveReagentImageLimits(app.db, req.body));

  app.get<{ Params: { chatId: string } }>("/:chatId/workspace", async (req, reply) => {
    const chat = await chats.getById(req.params.chatId);
    if (!chat) return reply.status(404).send({ error: "Chat not found" });
    const { workspaceDir } = await materializeWorkspace(app.db, chat.id, {
      chatMetadata: parseMetadata(chat.metadata),
      unlessHeld: true,
    });
    const notesDir = join(workspaceDir, REAGENT_CHARACTER_NOTES_DIR);
    const dossiers = await Promise.all(
      (await listDirectory(notesDir))
        .filter((entry) => entry.kind === "file" && entry.path.endsWith(".md"))
        .map(async (entry) => {
          const content = await readFile(join(notesDir, entry.path), "utf8").catch(() => "");
          const heading = content.match(/^#\s*(.+)$/m)?.[1]?.trim();
          return {
            path: `${REAGENT_CHARACTER_NOTES_DIR}/${entry.path}`,
            name: heading || entry.path.slice(0, -3),
            content,
          };
        }),
    );
    return {
      workspaceDir,
      memory: await readWorkspaceMemory(workspaceDir),
      simulation: await readWorkspaceText(workspaceDir, REAGENT_SIMULATION_FILE),
      files: await listDirectory(workspaceDir),
      dossiers,
    };
  });

  // The user's own edit rides on the transcript like the model's, so it is kept in fold order
  // and follows swipes, deletes and branches (see anchorForUserEdit for where it lands).
  const saveUserFile = async (chatId: string, path: string, content: string | null) => {
    const chat = await chats.getById(chatId);
    if (!chat) return null;
    // A reply being written read the file before this edit and may write it again from that copy,
    // which would silently undo the edit once the reply is saved.
    if (isReagentWorkspaceHeld(chat.id)) return "busy" as const;
    const messages = await chats.listMessages(chat.id);
    const edit: ReagentUserFileEdit = {
      path,
      content,
      ...anchorForUserEdit(messages, path),
      at: new Date().toISOString(),
    };
    let edits: ReagentUserFileEdit[] = [];
    await chats.patchMetadata(chat.id, (current) => {
      // Older edits of the same file at the same anchor are superseded; a scene's starting files stay.
      const kept = readReagentUserFileEdits(current).filter((entry) => entry.seed || !sameUserEditAnchor(entry, edit));
      kept.push(edit);
      edits = [...kept.filter((entry) => entry.seed), ...kept.filter((entry) => !entry.seed).slice(-200)];
      return { reagentUserFileEdits: edits };
    });
    return materializeWorkspace(app.db, chat.id, {
      messages,
      chatMetadata: { ...parseMetadata(chat.metadata), reagentUserFileEdits: edits },
      unlessHeld: true,
    });
  };
  const busy = { error: "A reply is being written. Save again once it has finished." };

  app.put<{ Params: { chatId: string } }>("/:chatId/memory", async (req, reply) => {
    const parsed = memoryBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    const saved = await saveUserFile(req.params.chatId, REAGENT_MEMORY_FILE, parsed.data.content);
    if (!saved) return reply.status(404).send({ error: "Chat not found" });
    if (saved === "busy") return reply.status(409).send(busy);
    return { memory: await readWorkspaceMemory(saved.workspaceDir) };
  });

  app.put<{ Params: { chatId: string } }>("/:chatId/file", async (req, reply) => {
    const parsed = fileBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    const saved = await saveUserFile(req.params.chatId, parsed.data.path, parsed.data.content);
    if (!saved) return reply.status(404).send({ error: "Chat not found" });
    if (saved === "busy") return reply.status(409).send(busy);
    return { path: parsed.data.path, content: saved.state[parsed.data.path] ?? null };
  });

  app.get<{ Params: { chatId: string } }>("/:chatId/approvals", async (req) => listPendingApprovals(req.params.chatId));

  app.get<{ Params: { chatId: string } }>("/:chatId/questions", async (req) => listPendingQuestions(req.params.chatId));

  app.post<{ Params: { id: string } }>("/questions/:id", async (req, reply) => {
    const parsed = answerBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    if (!resolveQuestion(req.params.id, parsed.data.answer))
      return reply.status(404).send({ error: "That question is no longer waiting." });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/approvals/:id", async (req, reply) => {
    const parsed = decisionBodySchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });
    const found = resolveApproval(req.params.id, parsed.data.decision);
    if (!found) return reply.status(404).send({ error: "That request is no longer waiting." });
    return { ok: true };
  });
}
