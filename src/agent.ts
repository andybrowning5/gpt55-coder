/**
 * GPT-5.5 Coder — a code implementation agent powered by OpenAI's GPT-5.5.
 *
 * Takes an implementation task (feature, bugfix, refactor) and carries it
 * out directly in the workspace: explores with Glob/Grep/Read, changes
 * files with Write/Edit, and verifies with Bash (tests, build).
 *
 * Reasoning effort is configurable per task via the `effort` input:
 * "none" | "low" | "medium" (default) | "high" | "xhigh".
 *
 * Implementation notes:
 *   - Uses the OpenAI Responses API with `previous_response_id` so
 *     GPT-5.5's reasoning state carries across tool-call turns.
 *   - The `openai` SDK reads OPENAI_API_KEY and OPENAI_BASE_URL from the
 *     environment, so calls automatically route through the Primordial
 *     key-injection proxy.
 *
 * Protocol: NDJSON over stdin/stdout.
 *   - First line on startup: {"type": "ready"}
 *   - Each incoming message produces zero or more
 *     {"type":"activity","tool":"...","description":"..."} events, then a
 *     final {"type":"response","content":"...","done":true} payload.
 */

import OpenAI from "openai";
import fastGlob from "fast-glob";
import { exec } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as readline from "node:readline";
import { promisify } from "node:util";

const execAsync = promisify(exec);

// --------------------------------------------------------------------------
// Types & protocol helpers
// --------------------------------------------------------------------------

const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh"] as const;
type Effort = (typeof EFFORT_LEVELS)[number];

interface IncomingMessage {
  task: string;
  effort?: Effort;
  root?: string;
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function activity(tool: string, description: string): void {
  emit({ type: "activity", tool, description });
}

// --------------------------------------------------------------------------
// Tool implementations
// --------------------------------------------------------------------------

const MAX_GLOB_RESULTS = 200;
const MAX_GREP_RESULTS = 200;
const DEFAULT_READ_LINES = 120;
const MAX_READ_LINES = 600;
const BASH_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TOOL_OUTPUT_CHARS = 24_000;

const IGNORE_GLOBS = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/.cache/**",
];

function resolveSafe(root: string, target: string): string {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, target);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) {
    throw new Error(`Path escapes workspace root: ${target} (root=${absRoot})`);
  }
  return absTarget;
}

function truncate(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n...(truncated; ${text.length - limit} more chars)`;
}

async function runGlob(root: string, pattern: string, cwd?: string): Promise<string> {
  const searchCwd = cwd ? resolveSafe(root, cwd) : path.resolve(root);
  const entries = await fastGlob(pattern, {
    cwd: searchCwd,
    onlyFiles: true,
    dot: false,
    ignore: IGNORE_GLOBS,
    suppressErrors: true,
  });
  const limited = entries.slice(0, MAX_GLOB_RESULTS);
  const truncatedNote =
    entries.length > MAX_GLOB_RESULTS
      ? `\n...(truncated; ${entries.length - MAX_GLOB_RESULTS} more)`
      : "";
  if (!limited.length) return "(no matches)";
  return limited.join("\n") + truncatedNote;
}

async function runGrep(
  root: string,
  pattern: string,
  opts: { glob?: string; path?: string; flags?: string },
): Promise<string> {
  const searchCwd = opts.path ? resolveSafe(root, opts.path) : path.resolve(root);
  const files = await fastGlob(opts.glob ?? "**/*", {
    cwd: searchCwd,
    onlyFiles: true,
    dot: false,
    ignore: IGNORE_GLOBS,
    suppressErrors: true,
  });

  let re: RegExp;
  try {
    re = new RegExp(pattern, opts.flags ?? "");
  } catch (err) {
    return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
  }

  const hits: string[] = [];
  for (const rel of files) {
    if (hits.length >= MAX_GREP_RESULTS) break;
    let content: string;
    try {
      content = await fs.readFile(path.join(searchCwd, rel), "utf8");
    } catch {
      continue;
    }
    if (content.includes("\0")) continue; // skip binaries heuristically
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
        if (hits.length >= MAX_GREP_RESULTS) break;
      }
    }
  }
  if (!hits.length) return "(no matches)";
  return hits.join("\n");
}

async function runRead(
  root: string,
  filePath: string,
  offset?: number,
  limit?: number,
): Promise<string> {
  const abs = resolveSafe(root, filePath);
  let content: string;
  try {
    content = await fs.readFile(abs, "utf8");
  } catch (err) {
    return `Error reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
  }
  const lines = content.split(/\r?\n/);
  const start = Math.max(0, (offset ?? 1) - 1);
  const lim = Math.min(MAX_READ_LINES, limit ?? DEFAULT_READ_LINES);
  const slice = lines.slice(start, start + lim);
  const numbered = slice
    .map((l, idx) => `${String(start + idx + 1).padStart(5, " ")}\t${l}`)
    .join("\n");
  const tail =
    start + lim < lines.length
      ? `\n...(${lines.length - (start + lim)} more lines not shown)`
      : "";
  return numbered + tail;
}

async function runWrite(root: string, filePath: string, content: string): Promise<string> {
  const abs = resolveSafe(root, filePath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, "utf8");
  const lineCount = content.split(/\r?\n/).length;
  return `Wrote ${filePath} (${lineCount} lines)`;
}

async function runEdit(
  root: string,
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): Promise<string> {
  const abs = resolveSafe(root, filePath);
  let content: string;
  try {
    content = await fs.readFile(abs, "utf8");
  } catch (err) {
    return `Error reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (oldString === newString) return "Error: old_string and new_string are identical.";
  const occurrences = content.split(oldString).length - 1;
  if (occurrences === 0) {
    return `Error: old_string not found in ${filePath}. Read the file and match its content exactly (including whitespace).`;
  }
  if (occurrences > 1 && !replaceAll) {
    return `Error: old_string occurs ${occurrences} times in ${filePath}. Add more surrounding context to make it unique, or set replace_all=true.`;
  }
  const updated = replaceAll
    ? content.split(oldString).join(newString)
    : content.replace(oldString, newString);
  await fs.writeFile(abs, updated, "utf8");
  return `Edited ${filePath} (${occurrences} replacement${occurrences === 1 ? "" : "s"})`;
}

async function runBash(root: string, command: string): Promise<string> {
  const cwd = path.resolve(root);
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: BASH_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      shell: "/bin/bash",
    });
    const combined = [stdout, stderr && `[stderr]\n${stderr}`].filter(Boolean).join("\n");
    return truncate(combined.trim() || "(no output, exit 0)");
  } catch (err) {
    const e = err as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message?: string };
    if (e.killed) return `Command timed out after ${BASH_TIMEOUT_MS / 1000}s: ${command}`;
    const combined = [e.stdout, e.stderr && `[stderr]\n${e.stderr}`].filter(Boolean).join("\n");
    return truncate(`Exit code ${e.code ?? "?"}\n${combined || e.message || ""}`.trim());
  }
}

// --------------------------------------------------------------------------
// OpenAI function-tool schemas (the model sees these definitions)
// --------------------------------------------------------------------------

const TOOL_DEFS: OpenAI.Responses.Tool[] = [
  {
    type: "function",
    name: "Glob",
    description:
      "Find files by glob pattern. Returns paths relative to the workspace root. " +
      "Ignores node_modules, .git, dist, build, .next, .cache. Capped at 200 results.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. 'src/**/*.ts'." },
        path: { type: "string", description: "Optional subdirectory to scope the glob." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "Grep",
    description:
      "Search file contents for a regex pattern. Returns matching lines as " +
      "'path:lineNo: text'. Capped at 200 hits. Skips binaries.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regex pattern (no surrounding /)." },
        glob: { type: "string", description: "Optional glob restricting searched files, e.g. '**/*.ts'." },
        path: { type: "string", description: "Optional subdirectory to scope the grep." },
        flags: { type: "string", description: "Optional regex flags (e.g. 'i')." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "Read",
    description:
      "Read a slice of a file. Returns numbered lines. Default 120 lines from the " +
      "start; max 600 lines per call. Always Read a file before you Edit it.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "File path relative to the workspace root." },
        offset: { type: "integer", description: "1-indexed line to start reading from." },
        limit: { type: "integer", description: "Number of lines to read (max 600)." },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "Write",
    description:
      "Create or overwrite a file with the given content. Creates parent directories " +
      "as needed. Prefer Edit for changing existing files.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "File path relative to the workspace root." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["file_path", "content"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "Edit",
    description:
      "Exact string replacement in a file. old_string must match the file content " +
      "exactly (including whitespace) and be unique unless replace_all is true.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "File path relative to the workspace root." },
        old_string: { type: "string", description: "Exact text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence (default false)." },
      },
      required: ["file_path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "Bash",
    description:
      "Run a shell command in the workspace root (bash). Use for running tests, " +
      "builds, linters, git status/diff, ls. 5-minute timeout; output capped at 24k chars.",
    strict: false,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
];

// --------------------------------------------------------------------------
// System prompt
// --------------------------------------------------------------------------

function buildSystemPrompt(root: string): string {
  return `You are GPT-5.5 Coder — a code implementation agent working inside a \
sandboxed copy of the user's workspace.

Your job is to take an implementation task (feature, bugfix, refactor) and
carry it out end to end: understand the relevant code, make the change, and
verify it.

# Operating rules

1. **Explore before you edit.** Use Glob/Grep/Read to find the relevant code
   and understand the existing conventions (naming, style, error handling,
   test layout) before changing anything. Always Read a file before Editing it.
2. **Follow the codebase's conventions.** Your change should read like the
   surrounding code wrote it. Do not reformat unrelated code.
3. **Make the minimal change that fully solves the task.** No drive-by
   refactors, no speculative abstractions, no unrequested features.
4. **Verify.** If the project has tests, a build step, or a linter that runs
   quickly, run the relevant subset with Bash after your change. If
   verification isn't possible, say so explicitly in your summary.
5. **Stay in scope.** The workspace root is \`${root}\`. All tool paths are
   relative to it; paths outside it are rejected.
6. **Never run destructive or network commands.** No git push, no package
   publishing, no rm -rf outside files you created, no curl/wget.

# Response format

End with a summary structured as:

  Changed:
  - path/to/file.ts — what was done and why
  - path/to/file.test.ts — new regression test for X

  Verified: <command(s) run and their outcome, or why verification wasn't possible>

Keep the summary factual and concise — it is consumed by another agent.`;
}

// --------------------------------------------------------------------------
// Core agent loop (Responses API with previous_response_id threading)
// --------------------------------------------------------------------------

const MODEL = "gpt-5.5";
const MAX_TURNS = 100;

/**
 * The OpenAI SDK expects its base URL to include the /v1 path segment
 * (default: https://api.openai.com/v1), but the Primordial key-injection
 * proxy sets OPENAI_BASE_URL to a bare localhost origin. Append /v1 when
 * it's missing so requests hit /v1/responses upstream.
 */
function openaiBaseURL(): string | undefined {
  const raw = process.env.OPENAI_BASE_URL;
  if (!raw) return undefined;
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : trimmed + "/v1";
}

type AuthMode = "subscription" | "api-key";

/**
 * Pick the auth mode. A ChatGPT/Codex subscription token (chatgpt-codex
 * key) takes precedence over a pay-per-use OpenAI API key — that's the
 * point of configuring it. Subscription traffic goes to the Codex backend
 * on chatgpt.com, which serves the same Responses API shape but requires
 * store:false and stream:true.
 */
function makeClient(): { client: OpenAI; auth: AuthMode } | null {
  const codexKey = process.env.CHATGPT_CODEX_API_KEY;
  if (codexKey) {
    const origin = (process.env.CHATGPT_CODEX_BASE_URL ?? "https://chatgpt.com").replace(/\/+$/, "");
    return {
      auth: "subscription",
      client: new OpenAI({
        apiKey: codexKey,
        baseURL: origin + "/backend-api/codex",
        defaultHeaders: {
          "OpenAI-Beta": "responses=experimental",
          originator: "codex_cli_rs",
        },
      }),
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return { auth: "api-key", client: new OpenAI({ baseURL: openaiBaseURL() }) };
  }
  return null;
}

/**
 * Prepare a response output item for resending as input on the next turn.
 * With store:false the server keeps no state, so the full history goes back
 * every turn — but server-assigned item ids must be stripped or the backend
 * rejects them.
 */
function sanitizeItem(item: OpenAI.Responses.ResponseOutputItem): Record<string, unknown> {
  const { id: _id, status: _status, ...rest } = item as unknown as Record<string, unknown>;
  return rest;
}

function extractText(output: OpenAI.Responses.ResponseOutputItem[]): string {
  let text = "";
  for (const item of output) {
    if (item.type !== "message") continue;
    for (const block of item.content) {
      if (block.type === "output_text") text += block.text;
    }
  }
  return text;
}

async function dispatchTool(
  name: string,
  input: Record<string, unknown>,
  root: string,
): Promise<string> {
  try {
    switch (name) {
      case "Glob":
        return await runGlob(
          root,
          String(input.pattern ?? ""),
          typeof input.path === "string" ? input.path : undefined,
        );
      case "Grep":
        return await runGrep(root, String(input.pattern ?? ""), {
          glob: typeof input.glob === "string" ? input.glob : undefined,
          path: typeof input.path === "string" ? input.path : undefined,
          flags: typeof input.flags === "string" ? input.flags : undefined,
        });
      case "Read":
        return await runRead(
          root,
          String(input.file_path ?? ""),
          typeof input.offset === "number" ? input.offset : undefined,
          typeof input.limit === "number" ? input.limit : undefined,
        );
      case "Write":
        return await runWrite(root, String(input.file_path ?? ""), String(input.content ?? ""));
      case "Edit":
        return await runEdit(
          root,
          String(input.file_path ?? ""),
          String(input.old_string ?? ""),
          String(input.new_string ?? ""),
          input.replace_all === true,
        );
      case "Bash":
        return await runBash(root, String(input.command ?? ""));
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (err) {
    return `Tool error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function summarizeToolCall(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case "Glob":
      return `glob ${JSON.stringify(input.pattern ?? "")}` + (input.path ? ` in ${input.path}` : "");
    case "Grep":
      return `grep ${JSON.stringify(input.pattern ?? "")}` + (input.glob ? ` glob=${input.glob}` : "");
    case "Read":
      return `read ${input.file_path ?? "?"}` + (input.offset ? ` @${input.offset}` : "");
    case "Write": {
      const len = typeof input.content === "string" ? input.content.length : 0;
      return `write ${input.file_path ?? "?"} (${len} chars)`;
    }
    case "Edit":
      return `edit ${input.file_path ?? "?"}` + (input.replace_all === true ? " (replace all)" : "");
    case "Bash":
      return String(input.command ?? "").slice(0, 160);
    default:
      return `${name} ${JSON.stringify(input).slice(0, 120)}`;
  }
}

async function handleMessage(msg: IncomingMessage): Promise<void> {
  const task = (msg.task ?? "").trim();
  const effort: Effort = msg.effort ?? "medium";
  // The Primordial sandbox mounts the user's code at $WORKSPACE and runs
  // the agent from its own code directory — root must resolve against the
  // workspace, not cwd, or the model edits the agent's own source instead
  // of the project.
  const wsBase = process.env.WORKSPACE ?? ".";
  const root = msg.root ? path.resolve(wsBase, msg.root) : wsBase;

  if (!task) {
    emit({
      type: "response",
      content: "Error: no task provided. Pass an implementation task in the `task` field.",
      done: true,
    });
    return;
  }
  if (!EFFORT_LEVELS.includes(effort)) {
    emit({
      type: "response",
      content: `Error: invalid effort "${effort}". Use one of: ${EFFORT_LEVELS.join(", ")}.`,
      done: true,
    });
    return;
  }
  const made = makeClient();
  if (!made) {
    emit({
      type: "response",
      content:
        "Error: no credentials found. Configure either an OpenAI API key " +
        "(OPENAI_API_KEY / `primordial keys add openai`) or a ChatGPT/Codex " +
        "subscription token (`primordial keys add chatgpt-codex`).",
      done: true,
      error: true,
    });
    return;
  }
  const { client, auth } = made;

  activity(
    "Coder",
    `model=${MODEL} auth=${auth} effort=${effort} root=${root} task=${task.slice(0, 200)}`,
  );

  const instructions = buildSystemPrompt(root);

  // store:false everywhere: the Codex subscription backend requires it, and
  // it works identically on api.openai.com — one code path for both auths.
  // The server keeps no state, so the full history (with encrypted
  // reasoning) is resent every turn.
  const history: Record<string, unknown>[] = [
    { type: "message", role: "user", content: [{ type: "input_text", text: task }] },
  ];
  let finalText = "";
  let turn = 0;

  try {
    while (turn < MAX_TURNS) {
      turn++;
      const stream = await client.responses.create({
        model: MODEL,
        reasoning: { effort: effort as OpenAI.ReasoningEffort },
        instructions,
        tools: TOOL_DEFS,
        input: history as unknown as OpenAI.Responses.ResponseInput,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
      });

      // Assemble output from output_item.done events: the Codex subscription
      // backend sends an EMPTY response.output on its response.completed
      // event (the platform API populates it). Item events work on both.
      const output: OpenAI.Responses.ResponseOutputItem[] = [];
      let completed = false;
      for await (const evt of stream) {
        if (evt.type === "response.output_item.done") output.push(evt.item);
        if (evt.type === "response.completed") completed = true;
        if (evt.type === "response.failed") {
          throw new Error(evt.response?.error?.message ?? "response.failed event");
        }
      }
      if (!completed) throw new Error("Stream ended without a response.completed event.");

      history.push(...output.map(sanitizeItem));

      const calls = output.filter(
        (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === "function_call",
      );
      if (!calls.length) {
        finalText = extractText(output);
        break;
      }

      for (const call of calls) {
        let input: Record<string, unknown>;
        try {
          input = JSON.parse(call.arguments || "{}");
        } catch {
          history.push({
            type: "function_call_output",
            call_id: call.call_id,
            output: "Error: tool arguments were not valid JSON.",
          });
          continue;
        }
        activity(call.name, summarizeToolCall(call.name, input));
        const result = await dispatchTool(call.name, input, root);
        history.push({ type: "function_call_output", call_id: call.call_id, output: result });
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    emit({
      type: "response",
      content: `GPT-5.5 Coder failed: ${detail}`,
      done: true,
      error: true,
    });
    return;
  }

  if (!finalText.trim()) {
    finalText =
      turn >= MAX_TURNS
        ? `Stopped after ${MAX_TURNS} turns without completing. Partial changes may be present in the workspace — run \`git diff\` to inspect them.`
        : "The model completed without producing a summary. Run `git diff` in the workspace to inspect changes.";
  }

  emit({ type: "response", content: finalText.trim(), done: true });
}

// --------------------------------------------------------------------------
// Main loop — NDJSON over stdin/stdout, plus CLI one-shot mode
// --------------------------------------------------------------------------

function parseIncoming(raw: string): IncomingMessage | "shutdown" {
  const trimmed = raw.trim();
  if (!trimmed) return { task: "" };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      // Platform shutdown signal — exit cleanly so the runner can capture
      // the workspace patch without waiting out the reader timeout.
      if (parsed.type === "shutdown") return "shutdown";
      // Primordial native message envelope: {"type": "message", "content": "..."}
      // The content is often itself a JSON task payload — parse recursively.
      if (parsed.type === "message" && typeof parsed.content === "string") {
        const inner = parseIncoming(parsed.content);
        if (inner === "shutdown") return "shutdown";
        return {
          task: inner.task,
          effort: inner.effort ?? parsed.effort ?? parsed.inputs?.effort,
          root: inner.root ?? parsed.root ?? parsed.inputs?.root,
        };
      }
      // Explicit inputs from runner: {"inputs": {"task": "..."}}
      if (parsed.inputs && typeof parsed.inputs.task === "string") {
        return {
          task: parsed.inputs.task,
          effort: parsed.inputs.effort,
          root: parsed.inputs.root,
        };
      }
      // Explicit schema wrapper: {"task": "..."}
      if (typeof parsed.task === "string") {
        return parsed as IncomingMessage;
      }
    } catch {
      // fall through
    }
  }
  return { task: trimmed };
}

async function main(): Promise<void> {
  emit({ type: "ready" });

  // One-shot CLI mode: a single CLI arg becomes the task. Used by the
  // Primordial sandbox dry-run path.
  const argPrompt = process.argv.slice(2).join(" ").trim();
  if (argPrompt) {
    const msg = parseIncoming(argPrompt);
    if (msg !== "shutdown") await handleMessage(msg);
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = parseIncoming(line);
    if (msg === "shutdown") process.exit(0);
    await handleMessage(msg);
  }
}

main().catch((err) => {
  const detail = err instanceof Error ? err.message : String(err);
  emit({ type: "response", content: `Fatal: ${detail}`, done: true, error: true });
  process.exit(1);
});
