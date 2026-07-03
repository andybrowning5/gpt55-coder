# GPT-5.5 Coder

A Primordial agent that implements code changes using OpenAI's **GPT-5.5**
with configurable reasoning effort. Give it a feature, bugfix, or refactor
task and a workspace; it explores the codebase, makes the change, and runs
tests/build to verify.

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `task` | yes | — | The implementation task, e.g. "add a `--json` flag to the CLI" |
| `effort` | no | `medium` | GPT-5.5 reasoning effort: `none`, `low`, `medium`, `high`, or `xhigh` |
| `root` | no | `.` | Directory (relative to the workspace) to work in |

Pick `effort` by task difficulty: `none`/`low` for mechanical edits where
latency matters, `medium` for typical features and fixes, `high`/`xhigh`
for gnarly cross-cutting changes worth the extra latency and cost.

## Run it

```bash
primordial run <this-repo-url> --workspace /path/to/your/project
```

Then send a task:

```json
{"task": "fix the off-by-one in src/pager.ts and add a regression test", "effort": "high"}
```

Plain text works too (uses default effort):

```
add input validation to the /signup endpoint
```

## Output

A summary of files created/modified with what was done in each, plus how the
change was verified (test/build commands and their outcome). The actual file
changes land in the sandboxed copy of your workspace and flow back through
Primordial's normal workspace diff/merge review.

## Requirements

One of (the key is injected via Primordial's security proxy — the agent
never sees it):

- **ChatGPT/Codex subscription** (usage billed to your plan, no API
  credits): sign in with Codex CLI (`codex login`), then run
  `scripts/sync-codex-key.sh` to store the token as the `chatgpt-codex`
  key. Takes precedence when both keys are configured. Codex rotates the
  token every ~8 days — re-run the script if runs start failing with 401.
  Note: OpenAI positions subscription tokens for personal/trusted
  automation; for production use they recommend platform API keys.
- **OpenAI API key** (pay-per-use): `primordial keys add openai`.

## Tools available to the model

`Glob`, `Grep`, `Read` (exploration) · `Write`, `Edit` (changes) · `Bash`
(verification — tests, builds, linters; 5-minute timeout per command). All
file paths are confined to the workspace root.

## Build

```bash
npm install
npm run build   # esbuild -> bundle.mjs (what the sandbox executes)
```
