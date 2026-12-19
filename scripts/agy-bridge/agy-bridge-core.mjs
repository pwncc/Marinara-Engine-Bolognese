// Pure parts of the Antigravity bridge: how a chat becomes one prompt for `agy -p`, how the reply becomes a
// chat completion again, and how the CLI is run. No server in here, so a regression can use it with a stub CLI.

/** What the CLI is told before the chat: it is an agent, and here it is only asked to write the next turn. */
export const BACKEND_PREAMBLE = [
  "You are acting as a plain text-generation backend for another application.",
  "Do not use any of your own tools, do not read, create or change any file, and do not make a plan or ask for approval.",
  "Below is a conversation. Write only the next assistant turn, exactly as the conversation's own instructions describe it.",
].join(" ");

const ROLE_LABEL = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL RESULT", developer: "SYSTEM" };

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && part.type === "text" ? String(part.text ?? "") : ""))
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

/** One prompt for the whole chat. */
export function buildPrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const parts = [BACKEND_PREAMBLE, ""];
  const tools = Array.isArray(body.tools) ? toolsBlock(body.tools) : "";
  if (tools) parts.push(tools, "");
  for (const message of messages) {
    const role = ROLE_LABEL[message?.role] ?? "USER";
    let text = textOf(message?.content);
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
