#!/usr/bin/env bun
/**
 * The benchmark for open models: the same questions, answer keys and scoring
 * as run.ts, but the agent is OpenCode driving a model on OpenRouter instead of
 * Claude Code. Results are written in the shape score.ts already reads.
 *
 * Usage:
 *   bun bench/run-open.ts --model openrouter/<org>/<model> [--name RUN] [--trials 3]
 *                         [--parallel 2] [--max-spend 15] [--conditions baseline,vena]
 *                         [--only id1,id2] [--questions file.json] [--dry-run]
 *
 * Needs an OpenRouter key in OPENROUTER_API_KEY or in bench/.openrouter-key.
 * Nothing else is passed to OpenCode: it runs with a clean environment and a
 * home folder of its own, so it can't pick up other keys, logins, skills or
 * settings from this machine.
 *
 * Keeping it a fair comparison with run.ts:
 *   - tools: read, grep and glob; in the vena condition also bash, allowed to
 *     run `vena-trace` and nothing else. No editing, web or subagents.
 *   - the question text and the Vena instructions are the same words
 *     (prompts.ts). Claude Code gets the Vena note as an appended system prompt;
 *     OpenCode has no "append", so it's put at the start of the message.
 *   - project instruction files (CLAUDE.md, opencode configs) are switched off.
 *     Outline's AGENTS.md may still be read by OpenCode; it's the same in both
 *     conditions, so it doesn't change the with/without comparison.
 *
 * Spending: every run's cost is added up, and no new run starts once the total
 * passes --max-spend (default $15). Re-running with the same --name resumes.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  BENCH_DIR, CONDITIONS, RESULTS_DIR, graphPath, loadQuestions, loadRepos, repoDir,
  type Condition, type Question,
} from "./lib";
import { prompt, venaSystemPrompt } from "./prompts";

/** One tool call, as run.ts records it. */
type ToolCall = { name: string; input: string; isVenaTrace: boolean; isError: boolean; output?: string };

// ---------- options ----------
function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}
const model = option("model", "");
if (!model.startsWith("openrouter/")) {
  console.error("Pass --model openrouter/<org>/<model>, e.g. --model openrouter/z-ai/glm-5.3");
  process.exit(1);
}
const shortModel = model.split("/").slice(-1)[0]!.replace(/[^a-z0-9.-]/gi, "-");
const runName = option("name", `open-${shortModel}-${new Date().toISOString().slice(0, 10)}`);
const trials = Number(option("trials", "3"));
const parallel = Number(option("parallel", "2"));
const maxSpend = Number(option("max-spend", "15"));
const conditions = option("conditions", CONDITIONS.join(",")).split(",") as Condition[];
const only = option("only", "").split(",").filter(Boolean);
const dryRun = process.argv.includes("--dry-run");
const TIMEOUT_MS = 15 * 60 * 1000;
/** Tool-call rounds per run before OpenCode stops the agent. */
const MAX_STEPS = 60;

// ---------- the answer format ----------
// Claude Code enforces a JSON schema; OpenCode can't, so the model is asked to
// end with the same JSON and the last JSON object in its reply is taken.
const ANSWER_FORMAT = [
  ``,
  `When you are done, end your reply with your answer as one JSON object and nothing after it:`,
  "```json",
  `{"locations": ["path/to/file.ts:123", "..."], "explanation": "one or two sentences"}`,
  "```",
].join("\n");

function message(q: Question, condition: Condition): string {
  const venaNote = condition === "vena" ? `${venaSystemPrompt(q.repo)}\n\n` : "";
  return `${venaNote}${prompt(q)}\n${ANSWER_FORMAT}`;
}

/** The last ```json block, or else the last {...} in the text, holding `locations`. */
export function extractAnswer(text: string): { locations: string[]; explanation?: string } | undefined {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!);
  const tail = text.lastIndexOf("{\"locations\"") >= 0 ? [text.slice(text.lastIndexOf("{\"locations\""))] : [];
  for (const candidate of [...blocks.reverse(), ...tail]) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end < start) continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (Array.isArray(parsed.locations)) {
        return { locations: parsed.locations.map(String), explanation: parsed.explanation };
      }
    } catch { /* try the next one */ }
  }
  return undefined;
}

// ---------- isolation ----------
const keyFile = resolve(BENCH_DIR, ".openrouter-key");
const apiKey = process.env.OPENROUTER_API_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");
const home = resolve(BENCH_DIR, ".opencode-home");
const configPath = resolve(home, "opencode.json");

/** The two agents: identical except for bash, which only vena gets, for vena-trace only. */
function openCodeConfig() {
  const off = { write: false, edit: false, patch: false, multiedit: false, list: false, webfetch: false,
    websearch: false, codesearch: false, todowrite: false, todoread: false, task: false, skill: false, lsp: false };
  const agent = (bash: boolean) => ({
    mode: "primary",
    maxSteps: MAX_STEPS,
    tools: { ...off, read: true, grep: true, glob: true, bash },
    permission: {
      edit: "deny", webfetch: "deny", doom_loop: "deny", external_directory: "allow",
      bash: bash ? { "*": "deny", "vena-trace *": "allow" } : { "*": "deny" },
    },
  });
  return {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    provider: { openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}" } } },
    agent: { "bench-baseline": agent(false), "bench-vena": agent(true) },
  };
}

/** A clean environment: the key, the vena-trace shim, a private home. Nothing else. */
const env: NodeJS.ProcessEnv = {
  PATH: `${resolve(BENCH_DIR, "bin")}:${process.env.PATH}`,
  HOME: home,
  XDG_CONFIG_HOME: resolve(home, ".config"),
  XDG_DATA_HOME: resolve(home, ".local/share"),
  XDG_CACHE_HOME: resolve(home, ".cache"),
  XDG_STATE_HOME: resolve(home, ".local/state"),
  TMPDIR: process.env.TMPDIR,
  LANG: process.env.LANG ?? "en_US.UTF-8",
  OPENROUTER_API_KEY: apiKey,
  OPENCODE_CONFIG: configPath,
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
};

function openCodeArgs(q: Question, condition: Condition): string[] {
  return ["run", "--pure", "--format", "json", "--model", model, "--agent", `bench-${condition}`, message(q, condition)];
}

// ---------- transcript parsing ----------
/**
 * Reads OpenCode's `--format json` events: the tool calls, the final text, and
 * tokens and cost summed over every step. Field names are read defensively —
 * the event shape isn't a documented contract.
 */
export function parseEvents(stdout: string) {
  const calls = new Map<string, ToolCall>();
  const texts: string[] = [];
  let cost = 0, inputTokens = 0, outputTokens = 0, steps = 0;
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    const part = event.part ?? event.properties?.part ?? event;
    if (event.type === "error" || part.type === "error") error = JSON.stringify(event.error ?? part.error ?? event).slice(0, 2000);
    if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
    if (part.type === "tool") {
      const input = part.state?.input ?? {};
      const summary = String(input.command ?? input.filePath ?? input.file_path ?? input.pattern ?? JSON.stringify(input));
      const isVenaTrace = part.tool === "bash" && /(^|[;&|\s(])vena-trace(\s|$)/.test(` ${summary}`);
      const status = part.state?.status;
      const output = String(part.state?.output ?? part.state?.error ?? "");
      calls.set(part.callID ?? part.id ?? `${calls.size}`, {
        name: part.tool, input: summary.slice(0, 300), isVenaTrace,
        isError: status === "error",
        output: isVenaTrace || status === "error" ? output.slice(0, 100_000) : undefined,
      });
    }
    if (part.type === "step-finish") {
      steps++;
      cost += Number(part.cost ?? 0);
      inputTokens += Number(part.tokens?.input ?? 0) + Number(part.tokens?.cache?.read ?? 0);
      outputTokens += Number(part.tokens?.output ?? 0) + Number(part.tokens?.reasoning ?? 0);
    }
  }
  return { text: texts.join("\n"), toolCalls: [...calls.values()], cost, inputTokens, outputTokens, steps, error };
}

// ---------- running ----------
let spent = 0;
let stopped = "";

type Job = { q: Question; condition: Condition; trial: number; outFile: string; cwd: string };

function runJob(job: Job): Promise<void> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn("opencode", openCodeArgs(job.q, job.condition), { cwd: job.cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      const parsed = parseEvents(stdout);
      spent += parsed.cost;
      // Out of credit or rate-limited: not an answer, and saving it would score 0%.
      if (/\b(402|429)\b|insufficient|credits/i.test(parsed.error ?? "") ) {
        if (!stopped) console.error(`\nOpenRouter refused the run: ${parsed.error}. Not saving it; stopping.`);
        stopped ||= "provider";
        done();
        return;
      }
      const answer = extractAnswer(parsed.text);
      // The same fields score.ts reads from a Claude Code result.
      const result = {
        is_error: !answer,
        structured_output: answer,
        total_cost_usd: parsed.cost,
        duration_ms: Date.now() - started,
        num_turns: parsed.steps,
        usage: { input_tokens: parsed.inputTokens, output_tokens: parsed.outputTokens },
        result: parsed.text.slice(-4000),
      };
      writeFileSync(job.outFile, JSON.stringify({
        questionId: job.q.id, condition: job.condition, trial: job.trial, model, agent: "opencode",
        exitCode: code, wallMs: Date.now() - started, toolCalls: parsed.toolCalls, result,
        error: parsed.error, rawStdout: answer ? undefined : stdout.slice(-200_000), stderr: stderr.slice(-5000) || undefined,
      }, null, 2));
      const vena = parsed.toolCalls.filter((t) => t.isVenaTrace);
      const venaNote = job.condition === "vena" ? ` vena-trace=${vena.length}` : "";
      console.log(`  done ${job.q.id} [${job.condition} #${job.trial}] exit=${code} cost=$${parsed.cost.toFixed(3)} ` +
        `tools=${parsed.toolCalls.length}${venaNote}${answer ? "" : " NO ANSWER"} (total $${spent.toFixed(2)})`);
      if (spent >= maxSpend && !stopped) {
        stopped = "budget";
        console.error(`\nSpent $${spent.toFixed(2)}, past --max-spend $${maxSpend}. No new runs will start.`);
      }
      done();
    });
  });
}

const repos = loadRepos();
const questions = loadQuestions().filter((q) => !only.length || only.includes(q.id));
const outDir = resolve(RESULTS_DIR, runName);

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
console.log(`Model: ${model} via OpenCode. Stops starting runs after $${maxSpend}. Results: ${outDir}`);
if (dryRun) {
  console.log("\nDry run. Example command for the first job:\n");
  if (jobs[0]) console.log(["opencode", ...openCodeArgs(jobs[0].q, jobs[0].condition)].map((a) => JSON.stringify(a)).join(" "));
  process.exit(0);
}
if (!apiKey) {
  console.error(`No OpenRouter key. Put it in ${keyFile} (one line) or set OPENROUTER_API_KEY.`);
  process.exit(1);
}

// A fresh private home each time, so nothing from an earlier run carries over.
rmSync(home, { recursive: true, force: true });
mkdirSync(home, { recursive: true });
writeFileSync(configPath, JSON.stringify(openCodeConfig(), null, 2));
mkdirSync(outDir, { recursive: true });

const queue = [...jobs];
await Promise.all(Array.from({ length: Math.max(1, parallel) }, async () => {
  while (queue.length && !stopped) await runJob(queue.shift()!);
}));
if (stopped) {
  console.error(`Stopped with ${queue.length} runs not started. Re-run the same command to continue; finished runs are kept.`);
  process.exit(2);
}
console.log(`\nFinished ($${spent.toFixed(2)}). Score it with: bun bench/score.ts ${runName} --questions <same file>`);
