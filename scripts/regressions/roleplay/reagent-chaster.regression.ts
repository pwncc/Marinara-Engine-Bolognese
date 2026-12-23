// REagent's Chaster tools, against a stand-in for Chaster's API: accounts are saved without their token ever
// coming back out, the writer sees both sides of a lock, acts on it as the account that keeps it, looks at a
// verification picture, and reaches any other endpoint through the catalogue. A read-only account changes
// nothing, and the account itself is never the model's to change.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REAGENT_SETTINGS } from "../../../packages/shared/src/index.js";
import type { DB } from "../../../packages/server/src/db/connection.js";
import { createFileNativeDB } from "../../../packages/server/src/db/file-backed-store.js";
import {
  addChasterAccount,
  chasterOverview,
  listChasterAccounts,
  updateChasterAccount,
} from "../../../packages/server/src/services/chaster/chaster-api.js";
import { createAppSettingsStorage } from "../../../packages/server/src/services/storage/app-settings.storage.js";
import {
  createReagentChasterTools,
  describeChasterNow,
} from "../../../packages/server/src/services/reagent/reagent-chaster.js";
import {
  buildReagentPromptBlock,
  createReagentExecutor,
  reagentToolDefinitions,
} from "../../../packages/server/src/services/reagent/reagent-tools.js";

const LOCK = "0123456789abcdef01234567";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const USERS: Record<string, { _id: string; username: string }> = {
  "wearer-token-000": { _id: "u-wearer", username: "sam" },
  "keeper-token-000": { _id: "u-keeper", username: "mira_keys" },
};
const lock = { endDate: new Date(Date.now() + 3 * 3600_000).toISOString(), isFrozen: false, status: "locked" };
const seen: Array<{ who: string; call: string; body: unknown }> = [];

const readBody = async (req: IncomingMessage) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : undefined;
};
const lockFor = (role: "wearer" | "keyholder") => ({
  _id: LOCK,
  title: "Week one",
  role,
  status: lock.status,
  endDate: role === "keyholder" ? lock.endDate : null,
  isAllowedToViewTime: role === "keyholder",
  displayRemainingTime: false,
  isFrozen: lock.isFrozen,
  canBeUnlocked: false,
  user: { username: "sam" },
  keyholder: { username: "mira_keys" },
  extensions: [{ _id: "e1", slug: "verification-picture", displayName: "Verification picture", mode: "unlimited" }],
});
const openApi = {
  paths: {
    "/locks/{lockId}": { get: { summary: "Get a lock by id" } },
    "/locks/{lockId}/settings": {
      post: {
        summary: "Update lock settings",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Settings" } } } },
      },
    },
    "/shared-locks": {
      post: {
        summary: "Create a shared lock",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
      },
    },
    "/current-user": { patch: { summary: "Change the account" } },
  },
  components: { schemas: { Settings: { type: "object", properties: { displayRemainingTime: { type: "boolean" } } } } },
};

const stub = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://stub");
  const send = (status: number, data?: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(data === undefined ? "" : JSON.stringify(data));
  };
  if (url.pathname === "/api-json") return send(200, openApi);
  if (url.pathname === "/signed/picture.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    return res.end(PNG);
  }
  const user = USERS[(req.headers.authorization ?? "").replace("Bearer ", "")];
  if (!user) return send(401, { message: "Unauthorized" });
  const body = await readBody(req);
  const call = `${req.method} ${url.pathname}`;
  seen.push({ who: user.username, call, body });
  const keeper = user.username === "mira_keys";
  if (call === "GET /auth/profile") return send(200, user);
  if (call === "GET /locks") return send(200, keeper ? [] : [lockFor("wearer")]);
  if (call === "POST /keyholder/locks/search") return send(201, { locks: keeper ? [lockFor("keyholder")] : [] });
  if (call === `GET /locks/${LOCK}`) return send(200, lockFor(keeper ? "keyholder" : "wearer"));
  if (call === `POST /locks/${LOCK}/update-time`) {
    if (!keeper && body.duration < 0) return send(403, { message: "A wearer cannot remove time" });
    lock.endDate = new Date(Date.parse(lock.endDate) + body.duration * 1000).toISOString();
    return send(204);
  }
  if (call === `POST /locks/${LOCK}/freeze`) {
    lock.isFrozen = body.isFrozen;
    return send(204);
  }
  if (call === `POST /locks/${LOCK}/unlock`) {
    lock.status = "unlocked";
    return send(204);
  }
  if (call === `GET /locks/${LOCK}/verification-pictures`)
    return send(200, [
      { imageKey: "verif/picture.png", submittedAt: new Date().toISOString(), verificationCode: "4821" },
    ]);
  if (call === "GET /files/verif%2Fpicture.png") return send(200, { url: `https://stub.invalid/signed/picture.png` });
  if (call === `POST /locks/${LOCK}/settings` || call === "POST /shared-locks") return send(201, { ok: true });
  return send(404, { message: `No ${call}` });
});
await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

const storageDir = mkdtempSync(join(tmpdir(), "marinara-reagent-chaster-"));
const dataDir = mkdtempSync(join(tmpdir(), "marinara-reagent-chaster-data-"));
const workspaceDir = mkdtempSync(join(tmpdir(), "marinara-reagent-chaster-ws-"));
process.env.FILE_STORAGE_DIR = storageDir;
process.env.DATA_DIR = dataDir;
process.env.CHASTER_API_BASE = base;
// The signed picture link Chaster hands out is https on another host; send it to the stand-in.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
  realFetch(String(input).replace("https://stub.invalid", base), init)) as typeof fetch;

const fileDb = await createFileNativeDB();
const db = fileDb as unknown as DB;

try {
  // a wrong token saves nothing; a right one is saved under the name Chaster reports, without the token
  await assert.rejects(addChasterAccount(db, { label: "x", token: "not-a-real-token", access: "full" }));
  const wearer = await addChasterAccount(db, { label: "Me", token: "wearer-token-000", access: "read" });
  const keeper = await addChasterAccount(db, { label: "Keyholder", token: "keeper-token-000", access: "full" });
  assert.equal(keeper.username, "mira_keys");
  assert.ok(!JSON.stringify(await listChasterAccounts(db)).includes("token"));
  const stored = (await createAppSettingsStorage(db).get("chasterAccounts")) ?? "";
  assert.ok(stored && !stored.includes("keeper-token-000"), "tokens are encrypted at rest");

  const overview = await chasterOverview(db);
  assert.equal(overview.find((entry) => entry.account.id === wearer.id)?.wearing[0]?.endDate, null);
  assert.ok(overview.find((entry) => entry.account.id === keeper.id)?.keeping[0]?.endDate);
  const now = describeChasterNow(overview) ?? "";
  assert.match(now, /Me \(Chaster user sam, read only\)/);
  assert.match(now, /wears "Week one".*timer hidden from this account/);
  assert.match(now, /keeps "Week one".*worn by sam.*left.*the wearer cannot see the timer/);

  const settings = {
    ...DEFAULT_REAGENT_SETTINGS,
    enabled: true,
    tools: { ...DEFAULT_REAGENT_SETTINGS.tools, chaster: true },
  };
  const names = (on: boolean) =>
    reagentToolDefinitions({ ...settings, tools: { ...settings.tools, chaster: on } }).map(
      (tool) => tool.function.name,
    );
  assert.ok(!names(false).includes("chaster_unlock"));
  assert.ok(names(true).includes("chaster_unlock") && names(true).includes("chaster_api_call"));
  const block = buildReagentPromptBlock({
    settings,
    workspaceDir,
    memory: "",
    toolNames: names(true),
    chasterNow: now,
  } as never);
  assert.match(block, /### Chaster right now/);
  assert.match(block, /keeps "Week one"/);

  const executor = createReagentExecutor({
    db,
    chatId: "scratch",
    chatName: "Scratch",
    settings,
    workspaceDir,
    characters: [{ id: "c-mira", name: "Mira" }],
    trackerCharacters: [],
    scene: { date: "", time: "", location: "", weather: "", temperature: "", recentEvents: [] } as never,
    callingCharacterId: "c-mira",
    onStatusPatch: () => {},
    onRosterRemove: () => {},
    onScenePatch: () => {},
    onFileVersion: () => {},
    chaster: createReagentChasterTools({ db }),
  });
  let calls = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await executor.execute({
      id: `call-${++calls}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    return { ok: outcome.result.success, text: outcome.result.result, media: outcome.media };
  };
  const last = () => seen[seen.length - 1]!;

  // acting on a lock goes out as the account that keeps it, without being told which
  const before = Date.parse(lock.endDate);
  const added = await call("chaster_change_time", { lock: LOCK, seconds: -3600 });
  assert.ok(added.ok, added.text);
  assert.match(added.text, /Removed 1h \(as Keyholder\)/);
  assert.equal(Date.parse(lock.endDate), before - 3600_000);
  assert.ok(seen.some((entry) => entry.who === "mira_keys" && entry.call.endsWith("/update-time")));

  assert.ok((await call("chaster_freeze", { lock: LOCK, frozen: true })).ok);
  assert.equal(lock.isFrozen, true);

  // the read-only account looks and changes nothing
  const refused = await call("chaster_change_time", { lock: LOCK, seconds: 60, account: "Me" });
  assert.ok(!refused.ok);
  assert.match(refused.text, /read only/);
  assert.ok((await call("chaster_lock", { lock: LOCK, account: "Me" })).ok);
  // ...until the user lets it act
  await updateChasterAccount(db, wearer.id, { access: "full" });
  assert.ok((await call("chaster_change_time", { lock: LOCK, seconds: 60, account: "sam" })).ok);
  assert.equal(last().who, "sam");

  // a verification picture reaches the model as an image
  const pictures = await call("chaster_verification_pictures", { lock: LOCK });
  assert.ok(pictures.ok, pictures.text);
  assert.match(pictures.text, /4821/);
  assert.equal(pictures.media.length, 1);
  assert.match(pictures.media[0]!.dataUrl, /^data:image\//);

  // everything else goes through the catalogue
  const found = await call("chaster_api_search", { query: "lock settings" });
  assert.match(found.text, /POST \/locks\/\{lockId\}\/settings/);
  assert.match(found.text, /displayRemainingTime/);
  const set = await call("chaster_api_call", {
    method: "POST",
    path: `/locks/${LOCK}/settings`,
    body: { displayRemainingTime: true },
  });
  assert.ok(set.ok, set.text);
  assert.deepEqual(seen.find((entry) => entry.call.endsWith("/settings"))?.body, { displayRemainingTime: true });
  assert.equal(seen.find((entry) => entry.call.endsWith("/settings"))?.who, "mira_keys");
  assert.ok(
    (
      await call("chaster_api_call", {
        method: "POST",
        path: "/shared-locks",
        body: { name: "Rules" },
        account: "Keyholder",
      })
    ).ok,
  );
  // an endpoint Chaster does not have, a path that escapes, and the account itself
  assert.ok(!(await call("chaster_api_call", { method: "POST", path: "/nope" })).ok);
  assert.ok(!(await call("chaster_api_call", { method: "GET", path: "/locks/../auth/profile" })).ok);
  const account = await call("chaster_api_call", {
    method: "PATCH",
    path: "/current-user",
    body: {},
    account: "Keyholder",
  });
  assert.match(account.text, /stays with the user/);
  assert.ok(!seen.some((entry) => entry.call === "PATCH /current-user"));

  const unlocked = await call("chaster_unlock", { lock: LOCK });
  assert.match(unlocked.text, /Unlocked \(as Keyholder\).*status unlocked/);
} finally {
  globalThis.fetch = realFetch;
  stub.close();
  await fileDb._fileStore.close();
  for (const dir of [storageDir, dataDir, workspaceDir]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can still hold a handle; the temp folder is cleaned up later.
    }
  }
}

process.stdout.write("REagent Chaster regression passed.\n");
