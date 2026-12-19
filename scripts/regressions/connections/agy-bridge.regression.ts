// The Antigravity bridge turns a chat into one prompt for `agy -p`, runs the CLI, and turns its reply back into a
// chat completion: plain text, or tool calls when the reply is the agreed JSON naming a tool the chat offered.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKEND_PREAMBLE,
  FILE_PROMPT,
  MAX_INLINE_PROMPT,
  MAX_PICTURES,
  buildPrompt,
  decodeImageDataUrl,
  parseEnvelope,
  parseModels,
  parseReply,
} from "../../agy-bridge/agy-bridge-core.mjs";
import { runAgy } from "../../agy-bridge/agy-bridge.mjs";

const tools = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
];

// ── the prompt ──
const saved: Array<{ name: string; ext: string; bytes: number }> = [];
const prompt = buildPrompt(
  {
    messages: [
      { role: "system", content: "You are Mari." },
      {
        role: "user",
        content: [
          { type: "text", text: "Open notes.txt" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"notes.txt"}' } }],
      },
      { role: "tool", name: "read", tool_call_id: "c1", content: "hello" },
    ],
    tools,
  },
  (name, image) => saved.push({ name, ext: image.ext, bytes: image.buffer.length }),
);
assert.deepEqual(saved, [{ name: "image-1.png", ext: "png", bytes: 8 }], "the picture goes to a file the CLI can open");
assert.match(prompt, /\[picture: @image-1\.png\]/);
assert.ok(prompt.startsWith(BACKEND_PREAMBLE), "the CLI is told it is only a text backend");
assert.match(prompt, /\[SYSTEM\]\nYou are Mari\./);
assert.match(prompt, /\[USER\]\nOpen notes\.txt\n/);
assert.ok(!prompt.includes("data:"), "and its bytes are not in the prompt");
assert.match(
  prompt,
  /\{"tool_calls":\[\{"name":"read","arguments":\{"path":"notes\.txt"\}\}\]\}/,
  "earlier calls are shown in the agreed shape",
);
assert.match(prompt, /\[TOOL RESULT\]\n\(read\) hello/);
assert.match(prompt, /- read: Read a file/);
assert.ok(prompt.trimEnd().endsWith("[ASSISTANT]"));
assert.ok(
  !buildPrompt({ messages: [{ role: "user", content: "hi" }] }).includes("TOOLS AVAILABLE"),
  "no tools, no tool text",
);

// only the newest pictures go along, and a web address cannot be passed on
const many = Array.from({ length: MAX_PICTURES + 2 }, () => ({
  role: "user",
  content: [{ type: "image_url", image_url: "data:image/jpeg;base64,/9j/" }],
}));
const keptNames: string[] = [];
const long = buildPrompt(
  { messages: [...many, { role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] },
  (name) => keptNames.push(name),
);
assert.equal(keptNames.length, MAX_PICTURES - 1, "the last eight, one of which was a web address");
assert.equal(keptNames[0], "image-4.jpg");
assert.equal((long.match(/an earlier picture, left out/g) ?? []).length, 3);
assert.match(long, /a picture that could not be passed on/);
assert.equal(decodeImageDataUrl("data:text/plain;base64,aGk="), null);

// a long chat goes in a file: Windows refuses a command line over about 32,000 characters (spawn ENAMETOOLONG)
assert.ok(MAX_INLINE_PROMPT + FILE_PROMPT.length < 30_000);
assert.match(FILE_PROMPT, /@conversation\.md/);
assert.ok(FILE_PROMPT.startsWith(BACKEND_PREAMBLE), "and the CLI is still told it is only a text backend");

// ── the reply ──
assert.deepEqual(parseReply("Just talk.\n", tools), { content: "Just talk.", tool_calls: [] });
const called = parseReply('```json\n{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}\n```', tools);
assert.equal(called.content, null);
assert.equal(called.tool_calls[0].function.name, "read");
assert.equal(called.tool_calls[0].function.arguments, '{"path":"a.txt"}');
assert.deepEqual(
  parseReply('{"tool_calls":[{"name":"made_up","arguments":{}}]}', tools).tool_calls,
  [],
  "an unknown tool is just text",
);
assert.deepEqual(parseReply('{"tool_calls":[{"name":"read"}]}', []).tool_calls, [], "no tools offered, no tool calls");
assert.equal(parseReply("{not json", tools).content, "{not json");

// ── what the CLI prints ──
assert.deepEqual(parseModels("Fetching available models...\ngemini-4-hydrogen-high\tGemini Hydrogen (High)\n"), [
  { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" },
]);
assert.equal(parseEnvelope('{"status":"SUCCESS","response":"ok"}').response, "ok");
assert.throws(() => parseEnvelope('{"status":"ERROR","error":"auth required"}'), /auth required/);

// ── running a CLI: a stub stands in for agy ──
const dir = mkdtempSync(join(tmpdir(), "agy-bridge-regression-"));
try {
  const stub = join(dir, "stub.mjs");
  writeFileSync(
    stub,
    `const i = process.argv.indexOf("-p");
     console.log(JSON.stringify({ status: "SUCCESS", response: "echo:" + process.argv[i + 1].length, usage: { input_tokens: 3 } }));`,
  );
  const out = await runAgy([stub, "-p", "hello"], { cwd: dir, bin: process.execPath, timeoutMs: 20_000 });
  assert.equal(parseEnvelope(out).response, "echo:5");
  await assert.rejects(
    runAgy([], { cwd: dir, bin: join(dir, "missing.exe"), timeoutMs: 5_000 }),
    /Could not start agy/,
  );
  const slow = join(dir, "slow.mjs");
  writeFileSync(slow, "setTimeout(() => {}, 30000);");
  await assert.rejects(runAgy([slow], { cwd: dir, bin: process.execPath, timeoutMs: 300 }), /did not answer/);
} finally {
  // A killed stub can still hold its folder for a moment on Windows; a leftover temp folder is harmless.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* best effort */
  }
}

console.log("Antigravity bridge regression passed.");
