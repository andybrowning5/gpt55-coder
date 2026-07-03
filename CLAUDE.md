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

- Two auth modes, selected in `makeClient()` by env presence; subscription
  wins when both are configured:
  - **subscription** (`CHATGPT_CODEX_API_KEY`, the `chatgpt-codex` key):
    Codex backend at `<origin>/backend-api/codex/responses` with headers
    `OpenAI-Beta: responses=experimental` and `originator: codex_cli_rs`.
    The bearer token is a ChatGPT OAuth access token (from Codex CLI's
    `~/.codex/auth.json`); no `chatgpt-account-id` header is needed. The
    backend REQUIRES `store: false` and `stream: true`.
  - **api-key** (`OPENAI_API_KEY`): `OPENAI_BASE_URL` via `openaiBaseURL()`,
    which appends `/v1` when missing — the Primordial proxy sets a bare
    localhost origin, but the SDK expects the `/v1` path included. Without
    this, calls 404. Never hardcode api.openai.com or chatgpt.com, or the
    key-injection proxy gets bypassed.
- One request shape for both modes: `store: false`, `stream: true`, full
  history resent every turn with `include: ["reasoning.encrypted_content"]`.
  Server-assigned item `id`/`status` fields must be stripped before resend
  (`sanitizeItem`). Do NOT reintroduce `previous_response_id` — the
  subscription backend rejects stored state.
- Assemble output from `response.output_item.done` events, NOT from
  `response.completed` — the subscription backend sends `response.output`
  EMPTY on completion (the platform API populates it; item events work on
  both).
- `reasoning.effort` accepts `none|low|medium|high|xhigh` on gpt-5.5.
  If the SDK's `ReasoningEffort` type lags behind the API, widen the cast
  in `handleMessage` rather than dropping levels.
- Subscription tokens rotate (~8 days); `scripts/sync-codex-key.sh`
  re-syncs the vault from Codex CLI's auth file.

## Testing

- No-key smoke test: `node bundle.mjs "dummy task"` with `OPENAI_API_KEY`
  unset must emit `ready` then a clean error response (no stack trace).
- Input validation: `{"task":"x","effort":"turbo"}` must be rejected with
  the list of valid efforts.
- E2E: run through Primordial against a scratch repo with a trivial task
  (e.g. "add a hello() function to util.js") and check the workspace diff.
