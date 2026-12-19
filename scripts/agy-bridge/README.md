# Antigravity bridge

An OpenAI-compatible endpoint in front of Google's `agy` CLI, so Professor Mari, REagent and any chat can use the
Gemini models on a Google AI plan. It runs the unmodified CLI in its headless mode (`agy -p`), signed in as you,
the same way a Claude Code bridge works.

1. Install `agy` and sign in once (run `agy`).
2. `node scripts/agy-bridge/agy-bridge.mjs` (listens on `127.0.0.1:5002`).
3. In Marinara add a **Custom** connection: base URL `http://127.0.0.1:5002/v1`, any API key, and a model from
   `agy models`, such as `gemini-4-hydrogen-medium`. The suffix is the reasoning effort.

How it behaves:

- Every request becomes one prompt for a fresh CLI conversation in an empty folder; the CLI is told not to use its
  own tools. Calls cost about 12k input tokens of the CLI's own instructions on top of the chat, and take a few seconds.
- Tools work: they are described to the model as text, and a reply that is the agreed JSON becomes `tool_calls`.
- Pictures work: each one is saved into the call's folder and shown to the CLI by name, the last 8 in a chat (earlier
  ones are left out). Only pictures sent inline are passed on, not web addresses. Temperature and other sampling
  settings do not reach the CLI.
- Saved CLI conversations pile up under `~/.gemini/antigravity-cli`; `agy conversations clean` removes old ones.
- Settings: `AGY_BIN`, `AGY_BRIDGE_PORT`, `AGY_BRIDGE_HOST`, `AGY_BRIDGE_CONCURRENCY` (2), `AGY_BRIDGE_TIMEOUT_SEC` (300).

Google's Antigravity terms allow wrapping the unmodified CLI through its supported interfaces and forbid reusing its
OAuth tokens elsewhere; the bridge never touches the tokens. Whether a consumer plan may be wrapped this way is
Google's call: if it is refused, the cost is losing Antigravity access.
