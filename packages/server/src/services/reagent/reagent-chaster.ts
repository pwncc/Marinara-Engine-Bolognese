// ──────────────────────────────────────────────
// REagent: Chaster tools
// ──────────────────────────────────────────────
// The writer can look at and run real Chaster locks through the accounts the user saved: a handful of tools
// for what a keyholder does every day, and chaster_api_search + chaster_api_call for everything else Chaster
// offers. Calls are real and immediate; regenerating a reply does not take them back.
import type { ChasterLockSummary, ChasterOverviewEntry, LLMToolDefinition } from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import {
  chasterOverview,
  chasterRequest,
  chasterWriteRefusal,
  fetchChasterFile,
  isChasterRead,
  loadChasterCatalog,
  matchChasterEndpoint,
  readChasterAccounts,
  searchChasterCatalog,
  type ChasterAccount,
} from "../chaster/chaster-api.js";
import { optimizeNoodleVisionImage } from "../noodle/noodle-vision.js";

const def = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({
    type: "function" as const,
    function: { name, description, parameters: { type: "object", properties, required } },
  }) satisfies LLMToolDefinition;

const LOCK = { type: "string", description: "Lock id from chaster_status." };
const ACCOUNT = {
  type: "string",
  description:
    "Which saved account makes the call, by its label or Chaster username. Optional: the account that keeps the lock is used, or the one that wears it.",
};

export const CHASTER_TOOLS: LLMToolDefinition[] = [
  def(
    "chaster_status",
    "The saved Chaster accounts and every lock they wear or keep, as they are right now: time left, frozen or not, limits, what blocks unlocking, extensions. Only reads.",
    {},
  ),
  def(
    "chaster_lock",
    "Everything Chaster knows about one lock, unabridged: every setting, permission, extension and its configuration, the combination state, emergency unlock, the last verification picture. Only reads.",
    { lock: LOCK, account: ACCOUNT },
    ["lock"],
  ),
  def(
    "chaster_history",
    "The lock's history, newest first: time added and removed, freezes, tasks, votes, verification pictures, who did what. Only reads.",
    {
      lock: LOCK,
      limit: { type: "integer", description: "How many entries, up to 100. Default 25." },
      extension: { type: "string", description: "Only entries of this extension slug." },
      account: ACCOUNT,
    },
    ["lock"],
  ),
  def(
    "chaster_change_time",
    "Add time to a real lock, or take time off it. Real and immediate. A wearer can only add; a keyholder can do both.",
    {
      lock: LOCK,
      seconds: {
        type: "integer",
        description: "Positive adds time, negative removes it. 3600 is an hour, 86400 a day.",
      },
      account: ACCOUNT,
    },
    ["lock", "seconds"],
  ),
  def(
    "chaster_freeze",
    "Freeze a real lock's timer, or let it run again. Keyholder only. Real and immediate.",
    { lock: LOCK, frozen: { type: "boolean" }, account: ACCOUNT },
    ["lock", "frozen"],
  ),
  def(
    "chaster_unlock",
    "Unlock a real lock: the session ends and the wearer gets their combination. A keyholder can do it at any moment; a wearer only once nothing blocks it. Real, immediate and final.",
    { lock: LOCK, account: ACCOUNT },
    ["lock"],
  ),
  def(
    "chaster_request_verification",
    "Ask the wearer for a verification picture now (the lock needs the Verification picture extension). Real and immediate.",
    { lock: LOCK, account: ACCOUNT },
    ["lock"],
  ),
  def(
    "chaster_verification_pictures",
    "The lock's verification pictures with their codes and dates, and the newest ones shown to you as real images so you can look at them.",
    {
      lock: LOCK,
      show: { type: "integer", description: "How many of the newest pictures to look at, 1 to 4. Default 1." },
      account: ACCOUNT,
    },
    ["lock"],
  ),
  def(
    "chaster_view_image",
    "Look at any Chaster picture by its file key (an `imageKey` or file key from another result): a task proof, a combination picture, an older verification picture.",
    { key: { type: "string" }, account: ACCOUNT },
    ["key"],
  ),
  def(
    "chaster_api_search",
    "Find Chaster API endpoints by what they do, with the fields each one takes. Everything Chaster can do is here: lock settings and limits, emergency unlock, permissions, every extension (tasks, pillory, dice, wheel of fortune, penalties, hygiene opening, share links, schedule), keyholding offers, shared locks with their rules, messages, notifications, profiles, statistics. Search before chaster_api_call.",
    {
      query: {
        type: "string",
        description: "A few words: 'shared lock create', 'tasks assign', 'settings', 'pillory'.",
      },
    },
    ["query"],
  ),
  def(
    "chaster_api_call",
    "Call any Chaster API endpoint as one of the saved accounts. Take the method, path and body from chaster_api_search. Anything other than a lookup is real and immediate.",
    {
      method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
      path: { type: "string", description: "Path with its ids filled in, such as /locks/<id>/settings." },
      body: { type: "object", description: "JSON body, when the endpoint takes one." },
      query: { type: "object", description: "Query string values, when the endpoint takes any." },
      account: ACCOUNT,
    },
    ["method", "path"],
  ),
];

export const CHASTER_PROMPT_LINE =
  "Chaster: the user has connected real Chaster accounts, and the locks below are real locks on a real person; what you do with these tools happens for real, at once, and regenerating the reply does not undo it. chaster_status, chaster_lock, chaster_history and chaster_verification_pictures look; chaster_change_time, chaster_freeze, chaster_unlock and chaster_request_verification act; chaster_api_search and chaster_api_call reach everything else (settings, limits, extensions, tasks, shared locks, offers, messages). A session with its rules set in advance is a shared lock: create it as the keyholding account (search 'shared lock') and give the user its link, https://chaster.app/explore/<sharedLockId>, to join. A character acts on a lock only when they, in the story, hold its key or wear it, and because they decide to: being asked, argued with or flattered is not a reason by itself, and neither is refusing on principle. Read the state before acting on it, and act once: check the result rather than repeating a call. When the wearer's timer is hidden from them, a character who knows the time tells it only if they choose to. The reply never mentions tools or API calls.";

type ChasterMedia = { kind: "image"; name: string; dataUrl: string; mimeType: string };
type ChasterToolResult = { text: string; media?: ChasterMedia[] };
export type ReagentChasterTools = Record<string, (args: Record<string, unknown>) => Promise<ChasterToolResult>>;

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function formatChasterDuration(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return [days ? `${days}d` : "", hours ? `${hours}h` : "", days || (hours && !minutes) ? "" : `${minutes}m`]
    .filter(Boolean)
    .join(" ");
}

function lockLine(lock: ChasterLockSummary, now: number) {
  const parts = [`"${lock.title || "untitled"}" (id ${lock.id})`, lock.status];
  if (lock.role === "keyholder") parts.push(`worn by ${lock.wearer ?? "someone"}`);
  else parts.push(lock.keyholder ? `key held by ${lock.keyholder}` : "self-locked, no keyholder");
  if (lock.endDate) {
    const left = (Date.parse(lock.endDate) - now) / 1000;
    parts.push(left > 0 ? `${formatChasterDuration(left)} left` : "timer has run out");
  } else if (lock.timeHiddenFromThisAccount) parts.push("timer hidden from this account");
  if (lock.frozen) parts.push("frozen");
  if (!lock.displayRemainingTime) parts.push("the wearer cannot see the timer");
  if (lock.canBeUnlocked) parts.push("can be unlocked now");
  if (lock.reasonsPreventingUnlocking.length) parts.push(`blocked by: ${lock.reasonsPreventingUnlocking.join(", ")}`);
  if (lock.maxLimitDate) parts.push(`hard end ${lock.maxLimitDate}`);
  if (lock.isTestLock) parts.push("test lock");
  if (lock.extensions.length)
    parts.push(`extensions: ${lock.extensions.map((extension) => extension.slug).join(", ")}`);
  return parts.join("; ");
}

/** The accounts and their locks as a few lines for the prompt, or null when no account is saved. */
export function describeChasterNow(entries: ChasterOverviewEntry[], now = Date.now()): string | null {
  if (entries.length === 0) return null;
  const lines: string[] = [];
  for (const entry of entries) {
    const { account } = entry;
    lines.push(
      `- ${account.label} (Chaster user ${account.username || "?"}${account.access === "read" ? ", read only" : ""})${
        entry.error ? `: could not be read (${entry.error})` : ""
      }`,
    );
    for (const lock of entry.wearing) lines.push(`  - wears ${lockLine(lock, now)}`);
    for (const lock of entry.keeping) lines.push(`  - keeps ${lockLine(lock, now)}`);
    if (!entry.error && entry.wearing.length + entry.keeping.length === 0) lines.push("  - no active locks");
  }
  return lines.join("\n");
}

const LOCK_ID = /^[a-f0-9]{24}$/i;
const SAFE_PATH = /^\/[A-Za-z0-9\-._~/%:@]*$/;

export function createReagentChasterTools(context: { db: DB; signal?: AbortSignal }): ReagentChasterTools {
  const { db, signal } = context;

  const lockId = (args: Record<string, unknown>) => {
    const id = str(args.lock);
    if (!LOCK_ID.test(id)) throw new Error("lock must be a lock id from chaster_status.");
    return id;
  };

  /** The named account, or the one that keeps the lock, or the one that wears it, or the only one. */
  async function pick(args: Record<string, unknown>, forLock?: string): Promise<ChasterAccount> {
    const accounts = await readChasterAccounts(db);
    if (accounts.length === 0)
      throw new Error("No Chaster account is connected. The user adds one in the chat's REagent settings.");
    const wanted = str(args.account).toLowerCase();
    if (wanted) {
      const found = accounts.find((account) =>
        [account.label, account.username, account.id].some((name) => name.toLowerCase() === wanted),
      );
      if (!found)
        throw new Error(
          `No saved account called ${str(args.account)}. Saved: ${accounts.map((account) => account.label).join(", ")}.`,
        );
      return found;
    }
    if (forLock) {
      const overview = await chasterOverview(db, signal);
      const holds = (list: "keeping" | "wearing") =>
        overview.find((entry) => entry[list].some((lock) => lock.id === forLock))?.account.id;
      const id = holds("keeping") ?? holds("wearing");
      const found = accounts.find((account) => account.id === id);
      if (found) return found;
    }
    if (accounts.length === 1) return accounts[0]!;
    throw new Error(`Say which account: ${accounts.map((account) => account.label).join(", ")}.`);
  }

  function mayWrite(account: ChasterAccount) {
    if (account.access !== "full")
      throw new Error(`The account ${account.label} is read only here; the user sets that in the REagent settings.`);
  }

  const json = (value: unknown) => JSON.stringify(value ?? { ok: true });

  async function picture(account: ChasterAccount, key: string): Promise<ChasterMedia | null> {
    const dataUrl = await optimizeNoodleVisionImage(await fetchChasterFile(account.token, key, signal));
    return dataUrl ? { kind: "image", name: key.split("/").pop() || "picture", dataUrl, mimeType: "image/jpeg" } : null;
  }

  async function write(args: Record<string, unknown>, path: (id: string) => string, body: unknown, done: string) {
    const id = lockId(args);
    const account = await pick(args, id);
    mayWrite(account);
    await chasterRequest(account.token, "POST", path(id), body, signal);
    const after = (await chasterRequest(account.token, "GET", `/locks/${id}`, undefined, signal).catch(() => null))
      ?.data as Record<string, any> | undefined;
    const state = after
      ? ` Now: status ${after.status}${after.endDate && after.isAllowedToViewTime !== false ? `, ends ${after.endDate}` : ""}${after.isFrozen ? ", frozen" : ""}.`
      : "";
    return { text: `${done} (as ${account.label}).${state}` };
  }

  return {
    async chaster_status() {
      const overview = await chasterOverview(db, signal);
      return {
        text:
          describeChasterNow(overview) ??
          "No Chaster account is connected. The user adds one in the chat's REagent settings.",
      };
    },

    async chaster_lock(args) {
      const id = lockId(args);
      const account = await pick(args, id);
      return { text: json((await chasterRequest(account.token, "GET", `/locks/${id}`, undefined, signal)).data) };
    },

    async chaster_history(args) {
      const id = lockId(args);
      const account = await pick(args, id);
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 25));
      const extension = str(args.extension);
      const { data } = await chasterRequest(
        account.token,
        "POST",
        `/locks/${id}/history`,
        { limit, ...(extension ? { extension } : {}) },
        signal,
      );
      return { text: json(data) };
    },

    async chaster_change_time(args) {
      const seconds = Math.trunc(Number(args.seconds));
      if (!Number.isFinite(seconds) || seconds === 0) throw new Error("seconds must be a whole number other than 0.");
      return write(
        args,
        (id) => `/locks/${id}/update-time`,
        { duration: seconds },
        `${seconds > 0 ? "Added" : "Removed"} ${formatChasterDuration(Math.abs(seconds)) || `${Math.abs(seconds)}s`}`,
      );
    },

    async chaster_freeze(args) {
      if (typeof args.frozen !== "boolean") throw new Error("frozen must be true or false.");
      return write(args, (id) => `/locks/${id}/freeze`, { isFrozen: args.frozen }, args.frozen ? "Frozen" : "Unfrozen");
    },

    async chaster_unlock(args) {
      return write(args, (id) => `/locks/${id}/unlock`, {}, "Unlocked");
    },

    async chaster_request_verification(args) {
      return write(
        args,
        (id) => `/extensions/verification-picture/${id}/request`,
        {},
        "Verification picture requested",
      );
    },

    async chaster_verification_pictures(args) {
      const id = lockId(args);
      const account = await pick(args, id);
      const { data } = await chasterRequest(
        account.token,
        "GET",
        `/locks/${id}/verification-pictures`,
        undefined,
        signal,
      );
      const entries = (Array.isArray(data) ? data : []) as Array<{
        imageKey?: string;
        submittedAt?: string;
        verificationCode?: string | null;
      }>;
      const newest = entries
        .slice()
        .sort((left, right) => Date.parse(right.submittedAt ?? "") - Date.parse(left.submittedAt ?? ""));
      const show = Math.min(4, Math.max(1, Number(args.show) || 1));
      const media: ChasterMedia[] = [];
      for (const entry of newest.slice(0, show)) {
        const image = entry.imageKey ? await picture(account, entry.imageKey).catch(() => null) : null;
        if (image) media.push(image);
      }
      return {
        text: json({
          count: newest.length,
          shown: media.length,
          pictures: newest.map(({ imageKey, submittedAt, verificationCode }) => ({
            imageKey,
            submittedAt,
            verificationCode,
          })),
        }),
        media,
      };
    },

    async chaster_view_image(args) {
      const key = str(args.key);
      if (!key) throw new Error("key is required.");
      const image = await picture(await pick(args), key);
      if (!image) throw new Error("That file is not a picture that can be shown.");
      return { text: `Showing ${image.name}.`, media: [image] };
    },

    async chaster_api_search(args) {
      const found = searchChasterCatalog(await loadChasterCatalog(), str(args.query));
      if (found.length === 0)
        return { text: "Nothing matches. Try other words: lock, extension, tasks, shared lock, offer, settings." };
      return {
        text: json(
          found.map((endpoint, index) => ({
            call: `${endpoint.method} ${endpoint.path}`,
            ...(endpoint.summary ? { summary: endpoint.summary } : {}),
            ...(endpoint.description ? { description: endpoint.description } : {}),
            ...(endpoint.query.length ? { query: endpoint.query } : {}),
            // Bodies are long; the best matches carry theirs, the rest say they have one.
            ...(endpoint.body === undefined
              ? {}
              : { body: index < 3 ? endpoint.body : "takes a body; search for this endpoint by name to see it" }),
            ...(endpoint.deprecated ? { deprecated: true } : {}),
            ...(isChasterRead(endpoint) ? { readOnly: true } : {}),
          })),
        ),
      };
    },

    async chaster_api_call(args) {
      const method = str(args.method).toUpperCase();
      const path = str(args.path).split("?")[0]!;
      if (!SAFE_PATH.test(path) || path.includes("..") || path.includes("//"))
        throw new Error("path must be an API path such as /locks/<id>.");
      const endpoint = matchChasterEndpoint(await loadChasterCatalog(), method, path);
      if (!endpoint) throw new Error(`Chaster has no ${method} ${path}. Find the endpoint with chaster_api_search.`);
      const refusal = chasterWriteRefusal(endpoint);
      if (refusal) throw new Error(refusal);
      const forLock = /^\/(?:locks|extensions\/[a-z-]+)\/([a-f0-9]{24})(?:\/|$)/i.exec(path)?.[1];
      const account = await pick(args, forLock);
      if (!isChasterRead(endpoint)) mayWrite(account);
      const query =
        args.query && typeof args.query === "object"
          ? new URLSearchParams(
              Object.entries(args.query as Record<string, unknown>)
                .filter(([, value]) => value !== null && value !== undefined)
                .map(([name, value]): [string, string] => [name, String(value)]),
            ).toString()
          : "";
      const body =
        method === "GET"
          ? undefined
          : args.body && typeof args.body === "object"
            ? args.body
            : endpoint.body
              ? {}
              : undefined;
      const { status, data } = await chasterRequest(
        account.token,
        method,
        query ? `${path}?${query}` : path,
        body,
        signal,
      );
      return { text: json({ status, as: account.label, data }) };
    },
  };
}
