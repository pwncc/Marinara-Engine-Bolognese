// REagent's browser: the Chrome (or Edge, Brave, Chromium) already installed on this machine, run
// headless and driven over its DevTools socket. `fetch_url` falls back to it for pages that plain
// HTTP cannot read: pages built by scripts and sites that refuse anything but a browser.
//
// It has its own profile folder in the data directory, so it never touches the user's own browser.
// ponytail: one page per call, no clicking or typing. Add input events here if a tool needs them.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { logger } from "../../lib/logger.js";
import { DATA_DIR } from "../../utils/data-dir.js";
import { sleep } from "../../utils/sleep.js";

const IDLE_SHUTDOWN_MS = 120_000;
const NAVIGATION_TIMEOUT_MS = 25_000;
const SETTLE_LIMIT_MS = 14_000;
/** Titles of the waiting rooms bot checks show; the page behind them loads a few seconds later. */
const CHALLENGE_TITLE =
  /just a moment|prove your humanity|attention required|verifying you are human|checking your browser/i;

export function looksLikeBotCheck(title: string, text: string) {
  return (
    CHALLENGE_TITLE.test(title) ||
    (text.length < 1_500 && /security verification|prove your humanity|enable javascript and cookies/i.test(text))
  );
}

export function findBrowserExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.REAGENT_BROWSER_PATH?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const tail of [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
    ]) {
      for (const root of roots) candidates.push(join(root, tail));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
      for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
        candidates.push(join(dir, name));
      }
    }
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

class BrowserSession {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  closed = false;
  userAgent = "";

  constructor(
    private readonly child: ChildProcess,
    private readonly socket: WebSocket,
  ) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (message.id !== undefined) {
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.pending.delete(message.id);
        if (message.error) waiting.reject(new Error(message.error.message ?? "Browser command failed."));
        else waiting.resolve(message.result ?? {});
      } else if (message.method) {
        for (const listener of this.listeners) listener(message.method, message.params ?? {}, message.sessionId);
      }
    });
    const end = () => this.dispose();
    socket.addEventListener("close", end);
    child.once("exit", end);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    if (this.closed) return Promise.reject(new Error("The browser has closed."));
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.pending.values()) waiting.reject(new Error("The browser has closed."));
    this.pending.clear();
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    if (this.child.exitCode === null) this.child.kill();
  }
}

let current: Promise<BrowserSession> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activePages = 0;

async function launch(executable: string): Promise<BrowserSession> {
  const profileDir = join(DATA_DIR, ".reagent-browser");
  await mkdir(profileDir, { recursive: true });
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--disable-extensions",
      "--mute-audio",
      "--window-size=1280,1600",
      "--disk-cache-size=33554432",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  const endpoint = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("The browser did not start in time.")), 20_000);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      // A browser already running on this profile hands the request over and exits.
      reject(new Error(`The browser exited while starting (code ${code}).`));
    });
  }).catch((error) => {
    child.kill();
    throw error;
  });
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not reach the browser.")), { once: true });
  });
  const session = new BrowserSession(child, socket);
  const version = await session.send("Browser.getVersion");
  // Headless Chrome names itself in its user agent, and sites refuse it for that alone.
  session.userAgent = String(version.userAgent ?? "").replace("HeadlessChrome", "Chrome");
  process.once("exit", () => session.dispose());
  logger.info("[reagent/browser] Started %s", executable);
  return session;
}

async function getSession(): Promise<BrowserSession> {
  const executable = findBrowserExecutable();
  if (!executable) {
    throw new Error(
      "No Chrome, Edge, Brave or Chromium found on this machine (set REAGENT_BROWSER_PATH to a browser to use one).",
    );
  }
  if (current) {
    const session = await current.catch(() => null);
    if (session && !session.closed) return session;
  }
  current = launch(executable);
  return current;
}

function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (activePages > 0 || !current) return;
    const closing = current;
    current = null;
    void closing
      .then(async (session) => {
        await session.send("Browser.close").catch(() => {});
        session.dispose();
      })
      .catch(() => {});
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref?.();
}

/** Close the browser now (tests, shutdown). */
export async function closeReagentBrowser() {
  if (idleTimer) clearTimeout(idleTimer);
  const closing = current;
  current = null;
  const session = await closing?.catch(() => null);
  if (!session) return;
  await session.send("Browser.close").catch(() => {});
  session.dispose();
}

export interface RenderedPage {
  url: string;
  title: string;
  /** What the in-page script returned. */
  value: unknown;
  /** JPEG of the visible page when asked for. */
  screenshot?: Buffer;
}

/**
 * Open `url`, wait until it has settled, run `script` in it (an expression; its JSON-serialisable
 * value comes back) and close the tab.
 */
export async function renderInBrowser(
  url: string,
  script: string,
  options: { signal?: AbortSignal; screenshot?: boolean } = {},
): Promise<RenderedPage> {
  const session = await getSession();
  activePages += 1;
  if (idleTimer) clearTimeout(idleTimer);
  let targetId = "";
  try {
    targetId = String((await session.send("Target.createTarget", { url: "about:blank" })).targetId);
    const sessionId = String((await session.send("Target.attachToTarget", { targetId, flatten: true })).sessionId);
    const send = (method: string, params: Record<string, unknown> = {}) => {
      if (options.signal?.aborted) throw new Error("Cancelled.");
      return session.send(method, params, sessionId);
    };
    const evaluate = async (expression: string) => {
      const answer = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      return (answer.result as { value?: unknown } | undefined)?.value;
    };
    await send("Page.enable");
    // A tab that believes it is in the background stops drawing, and pages that fill in as they
    // are drawn stay empty.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await send("Page.bringToFront").catch(() => {});
    await send("Emulation.setUserAgentOverride", { userAgent: session.userAgent, acceptLanguage: "en-US,en" });

    const loaded = new Promise<void>((resolve) => {
      const off = session.on((method, _params, from) => {
        if (from === sessionId && method === "Page.loadEventFired") {
          off();
          resolve();
        }
      });
      setTimeout(() => {
        off();
        resolve();
      }, NAVIGATION_TIMEOUT_MS);
    });
    const navigation = await send("Page.navigate", { url });
    if (navigation.errorText) throw new Error(`The browser could not open the page: ${navigation.errorText}`);
    await loaded;

    // Scripts keep filling the page after load, and a bot check swaps itself for the real page:
    // wait until the text stops growing and no waiting room is showing.
    let previousLength = -1;
    let steady = 0;
    let title = "";
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    while (Date.now() < deadline) {
      await sleep(600);
      const state = (await evaluate(
        "({ title: document.title, length: document.body ? document.body.innerText.length : 0 })",
      ).catch(() => null)) as { title?: string; length?: number } | null;
      if (!state) continue;
      title = state.title ?? "";
      const length = state.length ?? 0;
      steady = length > 0 && length === previousLength && !CHALLENGE_TITLE.test(title) ? steady + 1 : 0;
      previousLength = length;
      // Three equal readings in a row: an app that is still fetching its content changes sooner than that.
      if (steady >= 3) break;
    }

    const value = await evaluate(script);
    const finalUrl = String((await evaluate("location.href")) ?? url);
    let screenshot: Buffer | undefined;
    if (options.screenshot) {
      const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 72 });
      if (typeof shot.data === "string") screenshot = Buffer.from(shot.data, "base64");
    }
    return { url: finalUrl, title, value, ...(screenshot ? { screenshot } : {}) };
  } finally {
    activePages -= 1;
    if (targetId) void session.send("Target.closeTarget", { targetId }).catch(() => {});
    scheduleIdleShutdown();
  }
}
