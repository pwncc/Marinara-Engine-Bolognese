#!/usr/bin/env node
// Antigravity bridge: an OpenAI-compatible endpoint in front of the official `agy` CLI, so Professor Mari, REagent
// and any other chat can use a Google AI plan's Gemini models through Google's own agent, run unmodified in its
// headless mode (`agy -p`), signed in as you. Same idea as a Claude Code bridge.
//
//   node scripts/agy-bridge/agy-bridge.mjs            (listens on 127.0.0.1:5002)
//   Marinara: add a Custom connection, base URL http://127.0.0.1:5002/v1, any API key, a model from `agy models`.
//
// Needs `agy` installed and signed in once (run `agy` and log in). Google's Antigravity terms allow wrapping the
// unmodified CLI in headless mode; they do not allow reusing its tokens elsewhere, and this never touches them.
// Pictures in a chat are passed on (the last 8). Each call starts a fresh CLI conversation in an empty folder.
//
// Environment: AGY_BIN (path to agy), AGY_BRIDGE_PORT (5002), AGY_BRIDGE_HOST (127.0.0.1), AGY_BRIDGE_CONCURRENCY (2),
// AGY_BRIDGE_TIMEOUT_SEC (300).

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import {
  FILE_PROMPT,
  MAX_INLINE_PROMPT,
  buildPrompt,
  parseEnvelope,
  parseModels,
  parseReply,
} from "./agy-bridge-core.mjs";

const PORT = Number(process.env.AGY_BRIDGE_PORT) || 5002;
const HOST = process.env.AGY_BRIDGE_HOST || "127.0.0.1";
const CONCURRENCY = Math.max(1, Number(process.env.AGY_BRIDGE_CONCURRENCY) || 2);
const TIMEOUT_MS = (Number(process.env.AGY_BRIDGE_TIMEOUT_SEC) || 300) * 1000;
const AGY =
  process.env.AGY_BIN ||
  (process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")
    : join(homedir(), ".local", "bin", "agy"));

/** Runs the CLI with `args` in `cwd`; resolves with stdout. */
export function runAgy(args, { cwd, timeoutMs = TIMEOUT_MS, bin = AGY, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`agy did not answer within ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start agy at ${bin}: ${error.message}. Set AGY_BIN.`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (code !== 0 && !stdout.trim()) reject(new Error(`agy exited ${code}: ${stderr.trim().slice(-500)}`));
      else resolve(stdout);
    });
  });
}

let active = 0;
const waiting = [];
async function slot(task) {
  if (active >= CONCURRENCY) await new Promise((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await task();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

async function complete(body, signal) {
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "gemini-4-hydrogen-medium";
  const cwd = mkdtempSync(join(tmpdir(), "agy-bridge-"));
  try {
    const prompt = buildPrompt(body, (name, image) => writeFileSync(join(cwd, name), image.buffer));
    // The command line has a length limit (Windows: about 32,000 characters), so a long chat goes in a file.
    let asked = prompt;
    if (prompt.length > MAX_INLINE_PROMPT) {
      writeFileSync(join(cwd, "conversation.md"), prompt);
      asked = FILE_PROMPT;
    }
    const stdout = await slot(() =>
      runAgy(["-p", asked, "--output-format", "json", "--model", model, "--disable-slash-commands"], { cwd, signal }),
    );
    const envelope = parseEnvelope(stdout);
    return { envelope, reply: parseReply(String(envelope.response ?? ""), body.tools), model };
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

function usageOf(envelope) {
  const u = envelope.usage ?? {};
  return {
    prompt_tokens: u.input_tokens ?? 0,
    completion_tokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
    total_tokens: u.total_tokens ?? 0,
  };
}

function send(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  try {
    if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
      const output = await runAgy(["models"], { cwd: tmpdir(), timeoutMs: 60_000 });
      const data = parseModels(output).map((m) => ({ id: m.id, object: "model", owned_by: "google", name: m.label }));
      return send(res, 200, { object: "list", data });
    }
    if (req.method === "GET" && path === "/") return send(res, 200, { ok: true, bridge: "agy", agy: AGY });
    if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      const body = await readJson(req);
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      const { envelope, reply, model } = await complete(body, controller.signal);
      const id = `chatcmpl-agy-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      const finish = reply.tool_calls.length ? "tool_calls" : "stop";
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const chunk = (delta, finish_reason = null) =>
          res.write(
            `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
          );
        chunk({ role: "assistant" });
        if (reply.content) chunk({ content: reply.content });
        if (reply.tool_calls.length) chunk({ tool_calls: reply.tool_calls.map((call, index) => ({ index, ...call })) });
        chunk({}, finish);
        res.write(
          `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: usageOf(envelope) })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return send(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: reply.content,
              ...(reply.tool_calls.length ? { tool_calls: reply.tool_calls } : {}),
            },
            finish_reason: finish,
          },
        ],
        usage: usageOf(envelope),
      });
    }
    send(res, 404, { error: { message: `No route ${req.method} ${path}` } });
  } catch (error) {
    console.error(`[agy-bridge] ${error instanceof Error ? error.message : error}`);
    if (!res.headersSent)
      send(res, 502, { error: { message: error instanceof Error ? error.message : String(error), type: "agy_error" } });
    else res.end();
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, HOST, () =>
    console.log(`[agy-bridge] ${AGY}\n[agy-bridge] http://${HOST}:${PORT}/v1  (Custom connection, any API key)`),
  );
}
