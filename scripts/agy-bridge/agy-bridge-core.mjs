// Pure parts of the Antigravity bridge: how a chat becomes one prompt for `agy -p`, how the reply becomes a
// chat completion again, and how the CLI is run. No server in here, so a regression can use it with a stub CLI.

/** What the CLI is told before the chat: it is an agent, and here it is only asked to write the next turn. */
export const BACKEND_PREAMBLE = [
  "You are acting as a plain text-generation backend for another application.",
  "Do not use your own tools to create or change anything, do not make a plan, and do not ask for approval.",
  "The one thing you may open is a picture the conversation marks as [picture: @name]: look at it as if it were attached to that message.",
  "Below is a conversation. Write only the next assistant turn, exactly as the conversation's own instructions describe it.",
].join(" ");

const ROLE_LABEL = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL RESULT", developer: "SYSTEM" };

/** Pictures the CLI is shown at most; earlier ones in a long chat are left out, which is also what keeps calls cheap. */
export const MAX_PICTURES = 8;

/** `data:image/png;base64,...` as bytes and an extension; null for anything else (a web address cannot be fetched here). */
export function decodeImageDataUrl(url) {
  const match = /^data:image\/([a-z0-9.+-]+);base64,(.*)$/is.exec(String(url ?? ""));
  if (!match) return null;
  const ext = match[1].toLowerCase().replace("jpeg", "jpg").replace(/\+.*$/, "");
  return { ext, buffer: Buffer.from(match[2], "base64") };
}

function imageUrlOf(part) {
  const value = part?.image_url;
  return typeof value === "string" ? value : value?.url;
}

function textOf(content, onImage) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part?.type === "text") return String(part.text ?? "");
      if (part?.type === "image_url" || part?.type === "input_image") return onImage(imageUrlOf(part));
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function toolsBlock(tools) {
  const lines = tools
    .map((tool) => tool?.function)
    .filter((fn) => fn && typeof fn.name === "string")
    .map(
      (fn) =>
        `- ${fn.name}: ${fn.description ?? ""}\n  parameters (JSON schema): ${JSON.stringify(fn.parameters ?? {})}`,
    );
  if (lines.length === 0) return "";
  return [
    "TOOLS AVAILABLE TO THE ASSISTANT (these belong to the application, not to you):",
    ...lines,
    "",
    'To call tools, your whole reply must be one JSON object and nothing else: {"tool_calls":[{"name":"<tool name>","arguments":{...}}]}.',
    "You may list several calls. Otherwise reply in plain text. Never describe a tool call in prose instead of making it.",
  ].join("\n");
}

/** Longest prompt passed on the command line. Windows allows about 32,000 characters in all; a longer chat goes in a file. */
export const MAX_INLINE_PROMPT = 20_000;

/** What the CLI is asked on the command line when the conversation itself is in a file. */
export const FILE_PROMPT = `${BACKEND_PREAMBLE} The conversation is in the file @conversation.md. Open it and read all of it, then write only the next assistant turn.`;

/**
 * One prompt for the whole chat. A picture in it becomes `@image-N.ext`, which the CLI opens from its working folder;
 * `saveImage(name, image)` is called for each one that is kept, so the caller can write the file there.
 */
export function buildPrompt(body, saveImage = () => {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const total = messages.reduce(
    (sum, message) =>
      sum + (Array.isArray(message?.content) ? message.content.filter((part) => imageUrlOf(part)).length : 0),
    0,
  );
  let seen = 0;
  const onImage = (url) => {
    seen += 1;
    if (seen <= total - MAX_PICTURES) return "[an earlier picture, left out]";
    const image = decodeImageDataUrl(url);
    if (!image) return "[a picture that could not be passed on]";
    const name = `image-${seen}.${image.ext}`;
    saveImage(name, image);
    return `[picture: @${name}]`;
  };
  const parts = [BACKEND_PREAMBLE, ""];
  const tools = Array.isArray(body.tools) ? toolsBlock(body.tools) : "";
  if (tools) parts.push(tools, "");
  for (const message of messages) {
    const role = ROLE_LABEL[message?.role] ?? "USER";
    let text = textOf(message?.content, onImage);
    if (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const calls = message.tool_calls.map((call) => ({
        name: call?.function?.name,
        arguments: safeJson(call?.function?.arguments),
      }));
      text = `${text ? `${text}\n` : ""}${JSON.stringify({ tool_calls: calls })}`;
    }
    if (message?.role === "tool" && message.name) text = `(${message.name}) ${text}`;
    parts.push(`[${role}]`, text, "");
  }
  parts.push("[ASSISTANT]");
  return parts.join("\n");
}

function safeJson(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    return {};
  }
}

function jsonObjectIn(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1] : trimmed;
  if (!candidate.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** The CLI's reply as an assistant message: tool calls when it made them in the agreed shape, else text. */
export function parseReply(text, tools) {
  const known = new Set(
    (Array.isArray(tools) ? tools : []).map((tool) => tool?.function?.name).filter((name) => typeof name === "string"),
  );
  const parsed = known.size ? jsonObjectIn(text) : null;
  const calls = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls.filter((call) => known.has(call?.name)) : [];
  if (calls.length === 0) return { content: text.trim(), tool_calls: [] };
  return {
    content: null,
    tool_calls: calls.map((call, index) => ({
      id: `call_${Date.now().toString(36)}_${index}`,
      type: "function",
      function: {
        name: call.name,
        arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}),
      },
    })),
  };
}

/** `agy models` output: one `slug<TAB>Label` per line after a progress line. */
export function parseModels(output) {
  return output
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((cells) => cells.length >= 2 && /^[\w.-]+$/.test(cells[0].trim()))
    .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
}

/** The `--output-format json` envelope the CLI prints. */
export function parseEnvelope(stdout) {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("agy printed no JSON.");
  const envelope = JSON.parse(stdout.slice(start));
  if (envelope.status !== "SUCCESS") {
    throw new Error(`agy ended ${envelope.status ?? "without a status"}${envelope.error ? `: ${envelope.error}` : ""}`);
  }
  return envelope;
}
