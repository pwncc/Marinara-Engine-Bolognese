// ──────────────────────────────────────────────
// Routes: Chaster accounts and the user's own release button
// ──────────────────────────────────────────────
// Tokens go in and never come back out. The release route is the user's, not a tool: it unlocks a lock
// with a saved account whatever a character has decided.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ChasterError,
  addChasterAccount,
  chasterOverview,
  chasterRequest,
  readChasterAccounts,
  removeChasterAccount,
  updateChasterAccount,
} from "../services/chaster/chaster-api.js";

const accessSchema = z.enum(["full", "read"]);
const addSchema = z.object({
  label: z.string().max(60).default(""),
  token: z.string().min(10).max(4000),
  access: accessSchema.default("full"),
});
const patchSchema = z.object({ label: z.string().min(1).max(60).optional(), access: accessSchema.optional() });
const releaseSchema = z.object({ accountId: z.string().min(1), emergency: z.boolean().default(false) });
const LOCK_ID = /^[a-f0-9]{24}$/i;

export async function chasterRoutes(app: FastifyInstance) {
  const failure = (err: unknown) => ({
    status: err instanceof ChasterError && err.status >= 400 && err.status < 500 ? 400 : 502,
    error: err instanceof Error ? err.message : "Chaster could not be reached.",
  });

  app.get("/", async () => ({ accounts: await chasterOverview(app.db) }));

  app.post("/accounts", async (req, reply) => {
    const input = addSchema.parse(req.body);
    try {
      return await addChasterAccount(app.db, input);
    } catch (err) {
      const { status, error } = failure(err);
      return reply.status(status).send({ error });
    }
  });

  app.patch<{ Params: { id: string } }>("/accounts/:id", async (req, reply) => {
    const updated = await updateChasterAccount(app.db, req.params.id, patchSchema.parse(req.body));
    return updated ?? reply.status(404).send({ error: "No such account." });
  });

  app.delete<{ Params: { id: string } }>("/accounts/:id", async (req) => {
    await removeChasterAccount(app.db, req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { lockId: string } }>("/locks/:lockId/release", async (req, reply) => {
    const { accountId, emergency } = releaseSchema.parse(req.body);
    if (!LOCK_ID.test(req.params.lockId)) return reply.status(400).send({ error: "Not a lock id." });
    const account = (await readChasterAccounts(app.db)).find((entry) => entry.id === accountId);
    if (!account) return reply.status(404).send({ error: "No such account." });
    try {
      await chasterRequest(
        account.token,
        "POST",
        `/locks/${req.params.lockId}/${emergency ? "emergency-unlock" : "unlock"}`,
        {},
      );
      return { ok: true };
    } catch (err) {
      const { status, error } = failure(err);
      return reply.status(status).send({ error });
    }
  });
}
