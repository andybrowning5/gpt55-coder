# CLAUDE.md — GPT-5.5 Coder

Developer guidelines for working on the GPT-5.5 Coder agent.

## Purpose

A code implementation agent: takes a task, edits the workspace, verifies
with tests/build. The behavioral contract is fixed:

- Powered by OpenAI `gpt-5.5` via the Responses API.
- Reasoning effort configurable per task: `none` | `low` | `medium` |
  `high` | `xhigh` (default `medium`). Validate on input; reject unknown
  values with a helpful error rather than silently defaulting.
- Tool surface: Glob, Grep, Read, Write, Edit, Bash. All paths confined
  to the workspace root via `resolveSafe`.
- Not a review/analysis agent — it changes code. For read-only search use
  `explore-agent` instead.

## Build

```bash
npm install
npm run build         # esbuild -> bundle.mjs (single ESM file)
```

The bundle is what the Primordial sandbox executes. Source lives in
`src/agent.ts`.

## Protocol

NDJSON over stdin/stdout.

```
stdout: {"type":"ready"}
stdin:  {"task":"...", "effort":"high", "root":"."}
stdout: {"type":"activity","tool":"Grep","description":"grep \"login\""}
stdout: {"type":"activity","tool":"Edit","description":"edit src/auth/login.ts"}
stdout: {"type":"response","content":"Changed:\n- src/auth/login.ts ...","done":true}
```

A single CLI argument is also accepted as a one-shot task (Primordial
sandbox dry-run path).

The platform sends `{"type":"shutdown"}` on session stop — the agent must
exit 0 immediately (never treat it as a task) so the runner can capture
the workspace patch. Message envelopes may carry a JSON task payload in
`content`; `parseIncoming` parses it recursively.

## OpenAI specifics

- The `openai` SDK reads `OPENAI_API_KEY` from the environment. The base
  URL comes from `OPENAI_BASE_URL` via `openaiBaseURL()`, which appends
  `/v1` when missing — the Primordial proxy sets a bare localhost origin,
  but the SDK expects the `/v1` path included (its default is
  `https://api.openai.com/v1`). Without this, calls 404. Never hardcode
  `api.openai.com`, or the key-injection proxy gets bypassed.
- Conversation state threads via `previous_response_id`; only the new
  `function_call_output` items are sent each turn. `instructions` and
  `tools` are re-sent every call (they are not inherited).
- `reasoning.effort` accepts `none|low|medium|high|xhigh` on gpt-5.5.
  If the SDK's `ReasoningEffort` type lags behind the API, widen the cast
  in `handleMessage` rather than dropping levels.

## Testing

- No-key smoke test: `node bundle.mjs "dummy task"` with `OPENAI_API_KEY`
  unset must emit `ready` then a clean error response (no stack trace).
- Input validation: `{"task":"x","effort":"turbo"}` must be rejected with
  the list of valid efforts.
- E2E: run through Primordial against a scratch repo with a trivial task
  (e.g. "add a hello() function to util.js") and check the workspace diff.
