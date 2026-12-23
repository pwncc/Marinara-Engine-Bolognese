// ──────────────────────────────────────────────
// Chaster: saved accounts, API calls and the endpoint catalogue
// ──────────────────────────────────────────────
// Chaster (chaster.app) keeps timed locks. An account is one developer token, which acts as that Chaster
// user with every permission the user has. Tokens are encrypted at rest in one app setting, never sent to
// the client and never logged. The endpoint catalogue is Chaster's own OpenAPI description, read at run time
// so every option the service offers is reachable without a tool written for each.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ChasterAccess,
  ChasterAccountInfo,
  ChasterLockSummary,
  ChasterOverviewEntry,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { decryptApiKey, encryptApiKey } from "../../utils/crypto.js";
import { getDataDir } from "../../utils/data-dir.js";
import { newId } from "../../utils/id-generator.js";
import { createAppSettingsStorage } from "../storage/app-settings.storage.js";

export const CHASTER_ACCOUNTS_SETTING = "chasterAccounts";

const apiBase = () => (process.env.CHASTER_API_BASE || "https://api.chaster.app").replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = 20_000;
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OVERVIEW_MAX_AGE_MS = 15_000;

interface StoredAccount {
  id: string;
  label: string;
  access: ChasterAccess;
  tokenEncrypted: string;
  username: string;
  userId: string;
}

export interface ChasterAccount extends ChasterAccountInfo {
  token: string;
}

export class ChasterError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// ── Accounts ──

async function readStored(db: DB): Promise<StoredAccount[]> {
  const raw = await createAppSettingsStorage(db).get(CHASTER_ACCOUNTS_SETTING);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredAccount[]).filter((row) => row && typeof row.id === "string") : [];
  } catch {
    return [];
  }
}

async function writeStored(db: DB, rows: StoredAccount[]) {
  overviewCache = null;
  await createAppSettingsStorage(db).set(CHASTER_ACCOUNTS_SETTING, JSON.stringify(rows));
}

const publicInfo = (row: StoredAccount): ChasterAccountInfo => ({
  id: row.id,
  label: row.label,
  access: row.access === "read" ? "read" : "full",
  username: row.username,
  userId: row.userId,
});

/** Accounts with their tokens, for server-side calls only. One whose token can't be decrypted is left out. */
export async function readChasterAccounts(db: DB): Promise<ChasterAccount[]> {
  return (await readStored(db))
    .map((row) => ({ ...publicInfo(row), token: decryptApiKey(row.tokenEncrypted) }))
    .filter((row) => row.token);
}

export async function listChasterAccounts(db: DB): Promise<ChasterAccountInfo[]> {
  return (await readStored(db)).map(publicInfo);
}

/** Checks the token against Chaster, then saves the account under the username Chaster reports. */
export async function addChasterAccount(
  db: DB,
  input: { label: string; token: string; access: ChasterAccess },
): Promise<ChasterAccountInfo> {
  const token = input.token.trim();
  const profile = (await chasterRequest(token, "GET", "/auth/profile")).data as { _id?: string; username?: string };
  if (!profile?._id) throw new ChasterError("Chaster did not recognise that token.", 401);
  const rows = (await readStored(db)).filter((row) => row.userId !== profile._id);
  const row: StoredAccount = {
    id: newId(),
    label: input.label.trim() || profile.username || "Chaster",
    access: input.access,
    tokenEncrypted: encryptApiKey(token),
    username: profile.username ?? "",
    userId: profile._id,
  };
  await writeStored(db, [...rows, row]);
  return publicInfo(row);
}

export async function updateChasterAccount(
  db: DB,
  id: string,
  patch: { label?: string; access?: ChasterAccess },
): Promise<ChasterAccountInfo | null> {
  const rows = await readStored(db);
  const row = rows.find((entry) => entry.id === id);
  if (!row) return null;
  if (patch.label?.trim()) row.label = patch.label.trim();
  if (patch.access) row.access = patch.access;
  await writeStored(db, rows);
  return publicInfo(row);
}

export async function removeChasterAccount(db: DB, id: string) {
  await writeStored(
    db,
    (await readStored(db)).filter((row) => row.id !== id),
  );
}

// ── Calls ──

function errorText(data: unknown, status: number) {
  const message = (data as { message?: unknown } | null)?.message;
  const text = Array.isArray(message) ? message.join("; ") : typeof message === "string" ? message : "";
  return text || `Chaster answered ${status}.`;
}

export async function chasterRequest(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${apiBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) throw new ChasterError(errorText(data, response.status), response.status);
  if (method !== "GET") overviewCache = null;
  return { status: response.status, data };
}

/** The picture behind a Chaster file key (verification photos, task proofs), as bytes. */
export async function fetchChasterFile(token: string, fileKey: string, signal?: AbortSignal): Promise<Buffer> {
  const { data } = await chasterRequest(token, "GET", `/files/${encodeURIComponent(fileKey)}`, undefined, signal);
  const url = (data as { url?: string } | null)?.url;
  if (!url || !/^https:\/\//.test(url)) throw new ChasterError("Chaster gave no link for that file.", 404);
  const response = await fetch(url, { signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new ChasterError(`The file could not be downloaded (${response.status}).`, response.status);
  return Buffer.from(await response.arrayBuffer());
}

// ── Locks ──

type RawLock = Record<string, any>;

export function summarizeChasterLock(lock: RawLock): ChasterLockSummary {
  const timeVisible = lock.isAllowedToViewTime !== false && typeof lock.endDate === "string";
  return {
    id: String(lock._id ?? ""),
    title: String(lock.title ?? lock.sharedLock?.name ?? ""),
    role: lock.role === "keyholder" ? "keyholder" : "wearer",
    status: String(lock.status ?? ""),
    wearer: lock.user?.username ?? lock.customWearerName ?? null,
    keyholder: lock.keyholder?.username ?? null,
    startDate: lock.startDate ?? null,
    endDate: timeVisible ? lock.endDate : null,
    timeHiddenFromThisAccount: !timeVisible,
    displayRemainingTime: lock.displayRemainingTime !== false,
    hideTimeLogs: !!lock.hideTimeLogs,
    frozen: !!(lock.isFrozen ?? lock.frozenAt),
    minLimitDate: lock.minLimitDate ?? null,
    maxLimitDate: lock.maxLimitDate ?? null,
    canBeUnlocked: !!lock.canBeUnlocked,
    reasonsPreventingUnlocking: Array.isArray(lock.reasonsPreventingUnlocking)
      ? lock.reasonsPreventingUnlocking.map((reason: any) => String(reason?.reason ?? reason))
      : [],
    emergencyUnlockEnabled: !!(lock.emergencyUnlock?.enabled ?? lock.emergencyUnlock?.isEnabled),
    isTestLock: !!lock.isTestLock,
    extensions: Array.isArray(lock.extensions)
      ? lock.extensions.map((extension: any) => ({
          id: String(extension._id ?? ""),
          slug: String(extension.slug ?? ""),
          name: String(extension.displayName ?? extension.slug ?? ""),
          mode: String(extension.mode ?? ""),
        }))
      : [],
  };
}

let overviewCache: { at: number; entries: ChasterOverviewEntry[] } | null = null;

/** Every saved account with the locks it wears and the locks it keeps. Cached briefly; any write clears it. */
export async function chasterOverview(db: DB, signal?: AbortSignal): Promise<ChasterOverviewEntry[]> {
  if (overviewCache && Date.now() - overviewCache.at < OVERVIEW_MAX_AGE_MS) return overviewCache.entries;
  const stored = await listChasterAccounts(db);
  const usable = new Map((await readChasterAccounts(db)).map((account) => [account.id, account]));
  const entries = await Promise.all(
    stored.map(async (info): Promise<ChasterOverviewEntry> => {
      const account = usable.get(info.id);
      if (!account) return { account: info, wearing: [], keeping: [], error: "The saved token can't be read." };
      try {
        const [worn, kept] = await Promise.all([
          chasterRequest(account.token, "GET", "/locks", undefined, signal),
          chasterRequest(account.token, "POST", "/keyholder/locks/search", { status: "locked", limit: 50 }, signal),
        ]);
        return {
          account: info,
          wearing: ((worn.data as RawLock[]) ?? []).map(summarizeChasterLock),
          keeping: (((kept.data as { locks?: RawLock[] })?.locks ?? []) as RawLock[]).map((lock) => ({
            ...summarizeChasterLock(lock),
            role: "keyholder" as const,
          })),
        };
      } catch (err) {
        return { account: info, wearing: [], keeping: [], error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  overviewCache = { at: Date.now(), entries };
  return entries;
}

// ── Endpoint catalogue ──

export interface ChasterEndpoint {
  method: string;
  path: string;
  summary: string;
  description: string;
  tags: string[];
  query: string[];
  body: unknown;
  deprecated: boolean;
}

interface OpenApiDoc {
  paths: Record<string, Record<string, any>>;
  components?: { schemas?: Record<string, any> };
}

/** A schema with its references followed, trimmed to what a caller needs to fill it in. */
function compactSchema(schema: any, schemas: Record<string, any>, depth = 0): unknown {
  if (!schema || typeof schema !== "object") return undefined;
  if (schema.$ref) {
    const name = String(schema.$ref).split("/").pop()!;
    return depth > 4 ? name : compactSchema(schemas[name], schemas, depth + 1);
  }
  const parts: any[] = schema.allOf ?? [];
  const merged =
    parts.length > 0
      ? Object.assign(
          {},
          ...parts
            .map((part) => compactSchema(part, schemas, depth))
            .map((part) => (typeof part === "string" ? { type: part } : part)),
          {
            ...(schema.description ? { description: schema.description } : {}),
            ...(schema.nullable ? { nullable: true } : {}),
          },
        )
      : null;
  if (merged)
    return typeof merged.description === "string" ? { ...merged, description: clipText(merged.description) } : merged;
  const out: Record<string, unknown> = {};
  if (schema.type) out.type = schema.type;
  if (schema.enum) out.enum = schema.enum;
  if (schema.format) out.format = schema.format;
  for (const key of ["minimum", "maximum", "minLength", "maxLength", "nullable", "default"])
    if (schema[key] !== undefined) out[key] = schema[key];
  if (schema.description) out.description = clipText(String(schema.description));
  for (const key of ["oneOf", "anyOf"])
    if (Array.isArray(schema[key])) out[key] = schema[key].map((part: any) => compactSchema(part, schemas, depth + 1));
  if (schema.items) out.items = compactSchema(schema.items, schemas, depth + 1);
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, value]) => [name, compactSchema(value, schemas, depth + 1)]),
    );
    if (Array.isArray(schema.required)) out.required = schema.required;
  }
  return out;
}

const clipText = (text: string, limit = 240) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

export function buildChasterCatalog(doc: OpenApiDoc): ChasterEndpoint[] {
  const schemas = doc.components?.schemas ?? {};
  const endpoints: ChasterEndpoint[] = [];
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!operation || typeof operation !== "object" || !/^(get|post|put|patch|delete)$/.test(method)) continue;
      const content = operation.requestBody?.content ?? {};
      const bodySchema = content["application/json"]?.schema;
      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: String(operation.summary ?? "").trim(),
        description: String(operation.description ?? "").trim(),
        tags: Array.isArray(operation.tags) ? operation.tags : [],
        query: (operation.parameters ?? [])
          .filter((param: any) => param.in === "query")
          .map((param: any) => param.name),
        body: bodySchema
          ? compactSchema(bodySchema, schemas)
          : Object.keys(content).length > 0
            ? `(${Object.keys(content).join(", ")}: not callable from here)`
            : undefined,
        deprecated: !!operation.deprecated || /deprecated/i.test(String(operation.operationId ?? "")),
      });
    }
  }
  return endpoints;
}

let catalogCache: { at: number; endpoints: ChasterEndpoint[] } | null = null;
const catalogFile = () => join(getDataDir(), "chaster-openapi.json");

/** Chaster's endpoints, from its published description; the last copy on disk serves when Chaster can't be reached. */
export async function loadChasterCatalog(): Promise<ChasterEndpoint[]> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_MAX_AGE_MS) return catalogCache.endpoints;
  let doc: OpenApiDoc | null = null;
  try {
    const response = await fetch(`${apiBase()}/api-json`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const text = await response.text();
    doc = JSON.parse(text) as OpenApiDoc;
    await mkdir(getDataDir(), { recursive: true });
    await writeFile(catalogFile(), text);
  } catch (err) {
    logger.warn(err, "[chaster] Could not refresh the endpoint catalogue; using the saved copy");
    try {
      doc = JSON.parse(await readFile(catalogFile(), "utf8")) as OpenApiDoc;
    } catch {
      doc = null;
    }
  }
  if (!doc) {
    if (catalogCache) return catalogCache.endpoints;
    throw new ChasterError("Chaster's endpoint list could not be loaded.", 502);
  }
  catalogCache = { at: Date.now(), endpoints: buildChasterCatalog(doc) };
  return catalogCache.endpoints;
}

/** The catalogue entry a concrete call matches: `/locks/abc/freeze` matches `/locks/{lockId}/freeze`. */
export function matchChasterEndpoint(
  endpoints: ChasterEndpoint[],
  method: string,
  path: string,
): ChasterEndpoint | null {
  const wanted = path.split("?")[0]!.split("/");
  let best: ChasterEndpoint | null = null;
  let bestLiteral = -1;
  for (const endpoint of endpoints) {
    if (endpoint.method !== method) continue;
    const parts = endpoint.path.split("/");
    if (parts.length !== wanted.length) continue;
    let literal = 0;
    const fits = parts.every((part, index) => {
      if (part.startsWith("{")) return wanted[index] !== "";
      literal += 1;
      return part === wanted[index];
    });
    if (fits && literal > bestLiteral) {
      best = endpoint;
      bestLiteral = literal;
    }
  }
  return best;
}

export function searchChasterCatalog(endpoints: ChasterEndpoint[], query: string, limit = 12): ChasterEndpoint[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9{}/_-]+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  return endpoints
    .map((endpoint) => {
      const head = `${endpoint.method} ${endpoint.path} ${endpoint.summary} ${endpoint.tags.join(" ")}`.toLowerCase();
      const rest = endpoint.description.toLowerCase();
      const score = words.reduce((sum, word) => sum + (head.includes(word) ? 3 : rest.includes(word) ? 1 : 0), 0);
      return { endpoint, score: endpoint.deprecated ? score - 1 : score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((entry) => entry.endpoint);
}

/** POST endpoints that only look things up. */
const READ_POST =
  /\/(search|history|details|suggested|check-password|by-username|preview)$|^\/posts$|^\/favorites\/shared-locks$|^\/combinations\/verify-image$/;

export const isChasterRead = (endpoint: ChasterEndpoint) =>
  endpoint.method === "GET"
    ? !/\/(accept|archive)$/.test(endpoint.path)
    : endpoint.method === "POST" && READ_POST.test(endpoint.path);

// The lock, its extensions, shared locks and messages are all open to the model. What stays with the user is
// the Chaster account itself and the moderation and publishing tools that act on other people.
const NEVER_WRITE = [
  "/current-user",
  "/auth/profile",
  "/blocks",
  "/reports",
  "/api/developers",
  "/lock-stats",
  "/posts",
  "/notifications/channels",
  "/users",
];

/** Why the model may not make this call, or null when it may. */
export function chasterWriteRefusal(endpoint: ChasterEndpoint): string | null {
  if (isChasterRead(endpoint)) return null;
  const blocked = NEVER_WRITE.find((prefix) => endpoint.path === prefix || endpoint.path.startsWith(`${prefix}/`));
  return blocked
    ? `${endpoint.method} ${endpoint.path} changes the Chaster account itself; that stays with the user.`
    : null;
}
