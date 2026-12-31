#!/usr/bin/env bun
/**
 * Head-to-head copy of run.ts with extra conditions: `spannercg` (Google's SpannerCG
 * code graph through its own MCP tool), `vena-concise` (vena-trace with the trimmed
 * output) and `vena-ask` (vena-trace, told to start with the question in plain words).
 * Runs Claude Code headless on one repo's questions, and saves one JSON result per
 * (question, condition, trial).
 *
 * Usage:
 *   bun bench/run-h2h.ts [--repo hono] [--name RUN] [--trials 3] [--model opus] [--budget 1]
 *                        [--parallel 2] [--conditions baseline,vena,spannercg] [--only id1,id2]
 *                        [--questions file] [--dry-run]
 *
 * Re-running with the same --name skips results that already exist, so an
 * interrupted run picks up where it stopped.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  BENCH_DIR, CONDITIONS, RESULTS_DIR, graphPath, loadQuestions, loadRepos, repoDir,
  type Condition, type Question,
} from "./lib";
import { ANSWER_SCHEMA, prompt, venaSystemPrompt } from "./prompts";

// ---------- options ----------
function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}
const runName = option("name", new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"));
const trials = Number(option("trials", "3"));
const model = option("model", "opus");
const budgetUsd = option("budget", "1");
const parallel = Number(option("parallel", "2"));
/** `vena-concise`: vena-trace with the agent-trimmed plain output (test-file steps
 *  left out, repeated copies collapsed); same tools and prompt as `vena`. */
type Arm = Condition | "spannercg" | "vena-concise" | "vena-ask" | "vena-ask-lookup" | "vena-ask-handoff" | "vena-mcp";
const conditions = option("conditions", [...CONDITIONS, "spannercg"].join(",")).split(",") as Arm[];
const repoName = option("repo", "hono");
const SCRATCH = "/private/tmp/claude-501/-Users-temiralimov-Desktop-automarket/0453009e-e179-4413-99c4-3569e69c4b3f/scratchpad";
const spannercgMcp = (repo: string) => `${SCRATCH}/spannercg-mcp-${repo}.json`;
const CONCISE_BIN = `${SCRATCH}/vena-concise/bin`;
const SPANNERCG_TOOL = "mcp__spannercg__spannercg_explore";
const usesVena = (arm: Arm) => arm === "vena" || arm === "vena-concise" || arm === "vena-ask" || arm === "vena-ask-lookup" || arm === "vena-ask-handoff" || arm === "vena-mcp";
/** `vena-mcp`: Vena as two native MCP tools (scratchpad vena-mcp/server.ts), no shell. */
const VENA_FIND = "mcp__vena__vena_find";
const VENA_TRACE = "mcp__vena__vena_trace";
const venaMcp = (repo: string) => {
  const path = `${SCRATCH}/vena-mcp/config-${repo}.json`;
  writeFileSync(path, JSON.stringify({ mcpServers: { vena: { command: process.execPath, args: [`${SCRATCH}/vena-mcp/server.ts`, graphPath(repo)] } } }));
  return path;
};
/** The `vena-ask-handoff` instruction, for the tools instead of the shell command. */
const mcpSystemPrompt = () => [
  `A static data-flow tool, Vena, is available as two tools built from this repository's graph:`,
  `vena_find (a question in plain words) finds where a value starts; vena_trace (an address: file:line:name, e.g.`,
  `src/a.ts:38:res, file:name, or file:line) traces it. Forward (default) shows where a value ends up; back: true`,
  `shows where it came from. Hops marked ~inferred passed through a call Vena could not resolve, so they are`,
  `assumed, not proven. A hop's label says what arrives when it isn't the value itself: [part .p] property p of it,`,
  `[contained .p] it stored under property p, [result: …] a call's result, [computed: …] something computed from it.`,
  ``,
  `For this task, start by asking vena_find about the starting value, before reading any code: name the value (code`,
  `names in single quotes) and where it is, and leave out where it goes, e.g. "the 'amount' argument of`,
  `'Invoice.charge'". It lists the values and lines that match best, with addresses, and traces the first when it is`,
  `clearly ahead. Whenever you know where the value starts, whether from its list or from reading the code yourself,`,
  `call vena_trace on its address (file:line:name) before tracing by hand. Use its trace as your map, and check it`,
  `against the code: Vena can miss flow through object fields, storage, message passing and dynamic calls, and can`,
  `include hops that don't really happen.`,
].join("\n");
/** `vena-ask`: the `vena` prompt word for word, except that it starts by asking about the
 *  starting value in plain words instead of with an address the agent found first. The
 *  example is made up, so it names nothing in the bench repos. */
const ASK_FROM = "find the starting value, then run vena-trace on it before tracing by hand.";
const askSystemPrompt = (repo: string) => {
  const base = venaSystemPrompt(repo);
  if (!base.includes(ASK_FROM)) throw new Error("bench/prompts.ts changed: update ASK_FROM in run-h2h.ts");
  return base.replace(ASK_FROM, [
    `start by asking vena-trace about the starting value, before reading any code: name the value (code names`,
    `in single quotes, never backticks, which the shell would run) and where it is, and leave out where it goes,`,
    `e.g. vena-trace "the 'amount' argument of 'Invoice.charge'" <graph> [--back]. It lists the values and lines`,
    `that match best, with addresses, and traces the first when it is clearly ahead. When it only lists them,`,
    `run vena-trace on the address of the one you mean before tracing by hand.`,
  ].join("\n"));
};
/** `vena-ask-lookup`: `vena-ask` word for word, except that a question that only describes the
 *  value, without the code's names, looks them up with a quick search before asking. */
const LOOKUP_FROM = "start by asking vena-trace about the starting value, before reading any code:";
const lookupSystemPrompt = (repo: string) => {
  const ask = askSystemPrompt(repo);
  if (!ask.includes(LOOKUP_FROM)) throw new Error("askSystemPrompt changed: update LOOKUP_FROM in run-h2h.ts");
  return ask.replace(LOOKUP_FROM, [
    `start by asking vena-trace about the starting value. If the question only describes the value, without`,
    `the code's names, first look them up with a quick search (Grep for a distinctive word, or open the file the`,
    `question points to), then ask; otherwise ask before reading any code:`,
  ].join("\n"));
};
/** `vena-ask-handoff`: `vena-ask` word for word, except that its last sentence covers a start the
 *  agent found by reading as well as one from the list: Vena is the tracer, whoever found the start. */
const HANDOFF_FROM = /When it only lists them,\s+run vena-trace on the address of the one you mean before tracing by hand\./;
const handoffSystemPrompt = (repo: string) => {
  const ask = askSystemPrompt(repo);
  if (!HANDOFF_FROM.test(ask)) throw new Error("askSystemPrompt changed: update HANDOFF_FROM in run-h2h.ts");
  return ask.replace(HANDOFF_FROM, [
    `Whenever you know where the value starts, whether from its list or from reading the code yourself,`,
    `run vena-trace on its address (file:line:name) before tracing by hand.`,
  ].join("\n"));
};
const spannercgSystemPrompt = () => [
  `A code-graph tool, spannercg_explore (Google SpannerCG), is available as an MCP tool. Its graph was built from this repository:`,
  `symbols, references, call paths between symbols and what depends on them ("blast radius"), with each symbol\'s source.`,
  `Give it a question or symbol names; it returns the relevant symbols\' source with line numbers and the call paths among them.`,
  ``,
  `For this task, find the starting value, then call spannercg_explore on it before tracing by hand. Use its answer as`,
  `your map, and check it against the code.`,
].join("\n");
const only = option("only", "").split(",").filter(Boolean);
const dryRun = process.argv.includes("--dry-run");
const TIMEOUT_MS = 15 * 60 * 1000;

function claudeArgs(q: Question, condition: Arm): string[] {
  const tools = usesVena(condition) && condition !== "vena-mcp" ? "Read,Grep,Glob,Bash" : "Read,Grep,Glob";
  const allowed = condition === "vena-mcp" ? ["Read", "Grep", "Glob", VENA_FIND, VENA_TRACE]
    : usesVena(condition) ? ["Read", "Grep", "Glob", "Bash(vena-trace:*)"]
    : condition === "spannercg" ? ["Read", "Grep", "Glob", SPANNERCG_TOOL] : ["Read", "Grep", "Glob"];
  const args = [
    "-p", prompt(q),
    "--model", model,
    "--output-format", "stream-json",
    "--verbose",
    "--json-schema", JSON.stringify(ANSWER_SCHEMA),
    "--tools", tools,
    "--allowedTools", ...allowed,
    "--permission-mode", "dontAsk",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--max-budget-usd", budgetUsd,
  ];
  if (condition === "vena-mcp") {
    args.push("--mcp-config", venaMcp(q.repo), "--append-system-prompt", mcpSystemPrompt());
  } else if (usesVena(condition)) {
    const system = condition === "vena-ask" ? askSystemPrompt(q.repo)
      : condition === "vena-ask-lookup" ? lookupSystemPrompt(q.repo)
      : condition === "vena-ask-handoff" ? handoffSystemPrompt(q.repo) : venaSystemPrompt(q.repo);
    args.push("--append-system-prompt", system);
  }
  if (condition === "spannercg") args.push("--mcp-config", spannercgMcp(q.repo), "--append-system-prompt", spannercgSystemPrompt());
  return args;
}

// ---------- billing guard ----------
// Runs must bill the claude.ai subscription, never an Anthropic API key. Strip every
// variable that would make Claude Code use a key or token instead of the login.
// (--setting-sources "" already ignores settings files, including apiKeyHelper.)
const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${resolve(BENCH_DIR, "bin")}:${process.env.PATH}` };
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE", "ANTHROPIC_BASE_URL"]) {
  delete env[name];
}
/** The trimmed vena-trace comes first on PATH for the `vena-concise` arm. */
const envFor = (arm: Arm): NodeJS.ProcessEnv => arm === "vena-concise" ? { ...env, PATH: `${CONCISE_BIN}:${env.PATH}` } : env;

function assertSubscriptionLogin(): void {
  const status = spawnSync("claude", ["auth", "status"], { env, encoding: "utf8" });
  let auth: { loggedIn?: boolean; authMethod?: string } = {};
  try { auth = JSON.parse(status.stdout); } catch { /* handled below */ }
  if (!auth.loggedIn || auth.authMethod !== "claude.ai") {
    console.error(`Refusing to run: Claude Code is not using a claude.ai login (authMethod: ${auth.authMethod ?? "unknown"}).`);
    console.error("Runs would be billed to an API key. Log in with `claude auth login` and try again.");
    process.exit(1);
  }
}

// ---------- transcript parsing ----------
export type ToolCall = {
  name: string;
  /** Bash command, file path or search pattern, shortened. */
  input: string;
  isVenaTrace: boolean;
  isError: boolean;
  /** Start of the tool's output, kept for vena-trace calls and errors. */
  output?: string;
};

/**
 * Reads Claude Code's stream-json output: every tool call the agent made (with
 * whether it failed) and the final result event.
 */
function parseStream(stdout: string): { result: unknown; toolCalls: ToolCall[] } {
  const calls = new Map<string, ToolCall>();
  let result: unknown = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === "result") result = event;
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (event.type === "assistant" && block.type === "tool_use") {
        const input = block.input ?? {};
        // Vena's MCP tools are recorded as the CLI call they stand for, so analysis reads both arms alike.
        const back = input.back === true ? " --back" : "";
        const summary = block.name === VENA_FIND ? `vena-trace "${String(input.question ?? "")}"${back}`
          : block.name === VENA_TRACE ? `vena-trace ${String(input.address ?? "")}${back}`
          : String(input.command ?? input.file_path ?? input.pattern ?? JSON.stringify(input));
        calls.set(block.id, {
          name: block.name,
          input: summary.slice(0, 300),
          isVenaTrace: block.name === SPANNERCG_TOOL || block.name === VENA_FIND || block.name === VENA_TRACE
            || (block.name === "Bash" && /(^|[;&|\s(])vena-trace(\s|$)/.test(` ${summary}`)),
          isError: false,
        });
      } else if (event.type === "user" && block.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        call.isError = block.is_error === true;
        const text = typeof block.content === "string"
          ? block.content
          : (block.content ?? []).map((c: any) => c.text ?? "").join("");
        if (call.isVenaTrace || call.isError) call.output = text.slice(0, 100_000);
      }
    }
  }
  return { result, toolCalls: [...calls.values()] };
}

// ---------- running ----------
/** Set once a run reports a usage limit: no further runs start. */
let limitHit = false;

type Job = { q: Question; condition: Arm; trial: number; outFile: string; cwd: string };

function runJob(job: Job): Promise<void> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn("claude", claudeArgs(job.q, job.condition), { cwd: job.cwd, env: envFor(job.condition) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      const { result, toolCalls } = parseStream(stdout);
      // A usage limit (429) isn't an answer. Saving it would mark the run done,
      // so a resumed run would skip it and score it as 0%. Stop instead.
      const res = result as { api_error_status?: number; result?: string } | null;
      if (res?.api_error_status === 429) {
        if (!limitHit) console.error(`\nUsage limit reached: ${res.result ?? "429"}. Not saving this run; stopping.`);
        limitHit = true;
        done();
        return;
      }
      writeFileSync(job.outFile, JSON.stringify({
        questionId: job.q.id, condition: job.condition, trial: job.trial, model,
        exitCode: code, wallMs: Date.now() - started,
        toolCalls, result, rawStdout: result ? undefined : stdout, stderr: stderr || undefined,
      }, null, 2));
      const cost = (result as { total_cost_usd?: number } | null)?.total_cost_usd;
      const vena = toolCalls.filter((t) => t.isVenaTrace);
      const venaNote = job.condition !== "baseline"
        ? ` vena-trace=${vena.length}${vena.some((t) => t.isError) ? ` (${vena.filter((t) => t.isError).length} failed)` : ""}`
        : "";
      console.log(`  done ${job.q.id} [${job.condition} #${job.trial}] exit=${code} cost=$${cost?.toFixed(3) ?? "?"} tools=${toolCalls.length}${venaNote}`);
      done();
    });
  });
}

const repos = loadRepos();
const questions = loadQuestions().filter((q) => q.repo === repoName).filter((q) => !only.length || only.includes(q.id));
const outDir = resolve(RESULTS_DIR, runName);
mkdirSync(outDir, { recursive: true });

const jobs: Job[] = [];
for (const q of questions) {
  const config = repos[q.repo];
  if (!config) throw new Error(`Question ${q.id} uses unknown repo "${q.repo}"`);
  const cwd = repoDir(q.repo, config);
  if (!existsSync(cwd)) throw new Error(`Repo ${q.repo} not found at ${cwd}. Run bun bench/setup.ts first.`);
  if (conditions.some(usesVena) && !existsSync(graphPath(q.repo))) {
    throw new Error(`No Vena graph for ${q.repo}. Run bun bench/setup.ts ${q.repo} first.`);
  }
  if (conditions.includes("spannercg") && !existsSync(spannercgMcp(q.repo))) {
    throw new Error(`No SpannerCG MCP config for ${q.repo} at ${spannercgMcp(q.repo)}.`);
  }
  for (const condition of conditions) {
    for (let trial = 1; trial <= trials; trial++) {
      const outFile = resolve(outDir, `${q.id}__${condition}__${trial}.json`);
      if (!existsSync(outFile)) jobs.push({ q, condition, trial, outFile, cwd });
    }
  }
}

console.log(`Run "${runName}": ${jobs.length} runs to do (${questions.length} questions × ${conditions.join("/")} × ${trials} trials, minus finished ones).`);
console.log(`Model: ${model}. Budget cap per run: $${budgetUsd}. Results: ${outDir}`);
if (dryRun) {
  console.log("\nDry run. Example command for the first job:\n");
  if (jobs[0]) console.log(["claude", ...claudeArgs(jobs[0].q, jobs[0].condition)].map((a) => JSON.stringify(a)).join(" "));
  process.exit(0);
}

assertSubscriptionLogin();
const queue = [...jobs];
await Promise.all(Array.from({ length: Math.max(1, parallel) }, async () => {
  while (queue.length && !limitHit) await runJob(queue.shift()!);
}));
if (limitHit) {
  console.error(`Stopped with ${queue.length + 1}+ runs left. Re-run the same command after the limit resets; finished runs are kept.`);
  process.exit(2);
}
console.log(`\nFinished. Score it with: bun bench/score.ts ${runName}`);
