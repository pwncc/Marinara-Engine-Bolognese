// ──────────────────────────────────────────────
// Routes: Chaster accounts
// ──────────────────────────────────────────────
// Tokens go in and never come back out.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ChasterError,
  addChasterAccount,
  chasterOverview,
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
}
