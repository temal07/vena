#!/usr/bin/env bun
/**
 * Runs Claude Code headless (`claude -p`) on every question, with and without Vena,
 * and saves one JSON result per (question, condition, trial).
 *
 * Usage:
 *   bun bench/run.ts [--name RUN] [--trials 3] [--model opus] [--budget 1]
 *                    [--parallel 2] [--conditions baseline,vena] [--only id1,id2] [--dry-run]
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
const conditions = option("conditions", CONDITIONS.join(",")).split(",") as Condition[];
const only = option("only", "").split(",").filter(Boolean);
const dryRun = process.argv.includes("--dry-run");
const TIMEOUT_MS = 15 * 60 * 1000;

// ---------- prompts ----------
const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    locations: {
      type: "array",
      items: { type: "string", description: "Repo-relative `path/to/file.ts:line`" },
    },
    explanation: { type: "string" },
  },
  required: ["locations", "explanation"],
  additionalProperties: false,
};

function prompt(q: Question): string {
  const ask = q.direction === "back"
    ? "every place this value can come from (trace it backwards to its sources)"
    : "every place this value can end up (trace it forwards to where it is used)";
  return [
    `You are answering a data-flow question about the TypeScript repository in the current directory.`,
    ``,
    `Question: ${q.question}`,
    ...(q.target ? [`Starting point: ${q.target}`] : []),
    ``,
    `Find ${ask}. Follow the value across functions and files, including through function`,
    `arguments, parameters, return values and assignments. Do not modify any files.`,
    ``,
    `Unless the question says otherwise, report each step as a repo-relative \`file:line\`, using`,
    `the line where the variable, parameter, field or function that holds the value is declared.`,
    q.target
      ? `Do not include the starting point. List only locations you have evidence for.`
      : `You may include the location of the starting value. List only locations you have evidence for.`,
  ].join("\n");
}

function venaSystemPrompt(repo: string): string {
  return [
    `A static data-flow tool, vena-trace, is available through Bash. Its graph was built from this repository:`,
    `  vena-trace <target> ${graphPath(repo)} [--back] [--strict] [--depth N] [--max N]`,
    `<target> is \`file:line\` (e.g. src/a.ts:38), \`file:name\` (e.g. src/a.ts:res), or a bare name, which lists`,
    `matching addresses when it is ambiguous. A \`file:line\` that declares nothing traces the flow through that`,
    `line instead. Forward (default) shows where a value ends up; --back shows where`,
    `it came from. Hops marked ~inferred passed through a call Vena could not resolve, so they are assumed, not`,
    `proven; --strict drops them. Run each vena-trace call as its own command: shell loops are blocked.`,
    `A hop's label says what arrives when it isn't the value itself: [part .p] property p of it, [contained .p]`,
    `it stored under property p, [result: …] a call's result, [computed: …] something computed from it.`,
    ``,
    `For this task, find the starting value, then run vena-trace on it before tracing by hand. Use its trace as`,
    `your map, and check it against the code: Vena can miss flow through object fields, storage, message`,
    `passing and dynamic calls, and can include hops that don't really happen.`,
  ].join("\n");
}

function claudeArgs(q: Question, condition: Condition): string[] {
  const tools = condition === "vena" ? "Read,Grep,Glob,Bash" : "Read,Grep,Glob";
  const allowed = condition === "vena" ? ["Read", "Grep", "Glob", "Bash(vena-trace:*)"] : ["Read", "Grep", "Glob"];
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
  if (condition === "vena") args.push("--append-system-prompt", venaSystemPrompt(q.repo));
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
        const summary = String(input.command ?? input.file_path ?? input.pattern ?? JSON.stringify(input));
        calls.set(block.id, {
          name: block.name,
          input: summary.slice(0, 300),
          isVenaTrace: block.name === "Bash" && /(^|[;&|\s(])vena-trace(\s|$)/.test(` ${summary}`),
          isError: false,
        });
      } else if (event.type === "user" && block.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        call.isError = block.is_error === true;
        const text = typeof block.content === "string"
          ? block.content
          : (block.content ?? []).map((c: any) => c.text ?? "").join("");
        if (call.isVenaTrace || call.isError) call.output = text.slice(0, 1500);
      }
    }
  }
  return { result, toolCalls: [...calls.values()] };
}

// ---------- running ----------
/** Set once a run reports a usage limit: no further runs start. */
let limitHit = false;

type Job = { q: Question; condition: Condition; trial: number; outFile: string; cwd: string };

function runJob(job: Job): Promise<void> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn("claude", claudeArgs(job.q, job.condition), { cwd: job.cwd, env });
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
      const venaNote = job.condition === "vena"
        ? ` vena-trace=${vena.length}${vena.some((t) => t.isError) ? ` (${vena.filter((t) => t.isError).length} failed)` : ""}`
        : "";
      console.log(`  done ${job.q.id} [${job.condition} #${job.trial}] exit=${code} cost=$${cost?.toFixed(3) ?? "?"} tools=${toolCalls.length}${venaNote}`);
      done();
    });
  });
}

const repos = loadRepos();
const questions = loadQuestions().filter((q) => !only.length || only.includes(q.id));
const outDir = resolve(RESULTS_DIR, runName);
mkdirSync(outDir, { recursive: true });

const jobs: Job[] = [];
for (const q of questions) {
  const config = repos[q.repo];
  if (!config) throw new Error(`Question ${q.id} uses unknown repo "${q.repo}"`);
  const cwd = repoDir(q.repo, config);
  if (!existsSync(cwd)) throw new Error(`Repo ${q.repo} not found at ${cwd}. Run bun bench/setup.ts first.`);
  if (conditions.includes("vena") && !existsSync(graphPath(q.repo))) {
    throw new Error(`No Vena graph for ${q.repo}. Run bun bench/setup.ts ${q.repo} first.`);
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
