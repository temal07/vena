#!/usr/bin/env bun
/**
 * Grades a run against the hand-written answers in questions.json and prints a
 * baseline-vs-Vena comparison. Also writes results/<run>/scores.csv.
 *
 * Usage: bun bench/score.ts <runName> [--tolerance 1]
 *
 * A reported location counts as correct when the file matches and the line is
 * within --tolerance lines of a `required` or `acceptable` location.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { RESULTS_DIR, loadQuestions, normaliseLocation, type Question } from "./lib";

const runName = process.argv[2];
if (!runName || runName.startsWith("--")) {
  console.error("Usage: bun bench/score.ts <runName> [--tolerance 1]");
  process.exit(1);
}
const tolIndex = process.argv.indexOf("--tolerance");
const tolerance = tolIndex >= 0 ? Number(process.argv[tolIndex + 1]) : 1;

const questions = new Map(loadQuestions().map((q) => [q.id, q]));
const dir = resolve(RESULTS_DIR, runName);

function matches(loc: string, truth: string): boolean {
  const a = normaliseLocation(loc);
  const b = normaliseLocation(truth);
  if (!a || !b) return false;
  // Accept a path that ends with the expected path, in case the agent added a prefix.
  const sameFile = a.file === b.file || a.file.endsWith(`/${b.file}`);
  return sameFile && Math.abs(a.line - b.line) <= tolerance;
}

type Row = {
  id: string; condition: string; trial: number; difficulty: string; ok: boolean;
  recall: number; precision: number; perfect: boolean;
  costUsd: number; durationMs: number; turns: number; outputTokens: number;
  toolCalls: number; venaCalls: number; venaFailed: number;
};

/** A required entry may list alternatives as "a.ts:1|a.ts:5"; matching any one counts. */
const alternatives = (entry: string) => entry.split("|");

const exactly = (loc: string, truth: string) => {
  const a = normaliseLocation(loc);
  const b = normaliseLocation(truth);
  return !!a && !!b && a.line === b.line && (a.file === b.file || a.file.endsWith(`/${b.file}`));
};

/**
 * Counts required entries found. Each reported location can satisfy only one
 * required entry, so with a ±1 tolerance a single answer can't cover several
 * neighbouring lines. Exact matches are assigned first.
 */
function countFound(required: string[], locations: string[]): number {
  const used = new Set<number>();
  const satisfied = new Set<number>();
  for (const test of [exactly, matches]) {
    required.forEach((entry, r) => {
      if (satisfied.has(r)) return;
      const i = locations.findIndex((l, li) => !used.has(li) && alternatives(entry).some((alt) => test(l, alt)));
      if (i >= 0) { used.add(i); satisfied.add(r); }
    });
  }
  return satisfied.size;
}

function grade(q: Question, locations: string[]) {
  const allowed = [...q.required, ...(q.acceptable ?? [])].flatMap(alternatives);
  const found = countFound(q.required, locations);
  const correct = locations.filter((l) => allowed.some((t) => matches(l, t))).length;
  const recall = q.required.length ? found / q.required.length : 1;
  const precision = locations.length ? correct / locations.length : (q.required.length ? 0 : 1);
  return { recall, precision, perfect: recall === 1 && precision === 1 };
}

const rows: Row[] = [];
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const data = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
  const q = questions.get(data.questionId);
  if (!q) continue;
  const r = data.result ?? {};
  const answer = r.structured_output as { locations?: string[] } | undefined;
  const ok = !r.is_error && Array.isArray(answer?.locations);
  const g = ok ? grade(q, answer!.locations!) : { recall: 0, precision: 0, perfect: false };
  rows.push({
    id: q.id, condition: data.condition, trial: data.trial, difficulty: q.difficulty ?? "unrated", ok, ...g,
    costUsd: r.total_cost_usd ?? 0, durationMs: r.duration_ms ?? data.wallMs ?? 0,
    turns: r.num_turns ?? 0, outputTokens: r.usage?.output_tokens ?? 0,
    // Runs from before tool-call logging have no toolCalls; they show as -1.
    toolCalls: Array.isArray(data.toolCalls) ? data.toolCalls.length : -1,
    venaCalls: Array.isArray(data.toolCalls) ? data.toolCalls.filter((t: any) => t.isVenaTrace && !t.isError).length : -1,
    venaFailed: Array.isArray(data.toolCalls) ? data.toolCalls.filter((t: any) => t.isVenaTrace && t.isError).length : -1,
  });
}

if (!rows.length) {
  console.error(`No results found in ${dir}`);
  process.exit(1);
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

/** "used vena" = share of runs with at least one successful vena-trace call. */
function venaColumns(rs: Row[]): string[] {
  const logged = rs.filter((r) => r.venaCalls >= 0);
  if (!logged.length) return ["not logged".padStart(10), "".padStart(11), "".padStart(12)];
  return [
    pct(mean(logged.map((r) => (r.venaCalls > 0 ? 1 : 0)))).padStart(10),
    mean(logged.map((r) => r.venaCalls)).toFixed(1).padStart(11),
    String(logged.reduce((sum, r) => sum + r.venaFailed, 0)).padStart(12),
  ];
}

function summarise(label: string, subset: Row[]) {
  const conditions = [...new Set(subset.map((r) => r.condition))].sort();
  console.log(`\n${label}`);
  console.log("condition   runs  failed  recall  precision  perfect  avg cost  avg time  avg turns  used vena  vena calls  vena errors");
  for (const c of conditions) {
    const rs = subset.filter((r) => r.condition === c);
    console.log([
      c.padEnd(10), String(rs.length).padStart(5), String(rs.filter((r) => !r.ok).length).padStart(7),
      pct(mean(rs.map((r) => r.recall))).padStart(7), pct(mean(rs.map((r) => r.precision))).padStart(10),
      pct(mean(rs.map((r) => (r.perfect ? 1 : 0)))).padStart(8),
      `$${mean(rs.map((r) => r.costUsd)).toFixed(3)}`.padStart(9),
      `${(mean(rs.map((r) => r.durationMs)) / 1000).toFixed(0)}s`.padStart(9),
      mean(rs.map((r) => r.turns)).toFixed(1).padStart(10),
      ...venaColumns(rs),
    ].join(" "));
  }
}

console.log(`Run "${runName}" — ${rows.length} results, line tolerance ±${tolerance}`);
summarise("All questions", rows);
for (const d of ["easy", "medium", "hard", "unrated"]) {
  const subset = rows.filter((r) => r.difficulty === d);
  if (subset.length) summarise(`Difficulty: ${d}`, subset);
}

// Per question: where does Vena change the outcome?
console.log("\nPer question (mean recall, baseline → vena)");
for (const id of [...new Set(rows.map((r) => r.id))].sort()) {
  const b = mean(rows.filter((r) => r.id === id && r.condition === "baseline").map((r) => r.recall));
  const v = mean(rows.filter((r) => r.id === id && r.condition === "vena").map((r) => r.recall));
  const mark = v - b > 0.2 ? "  ▲ Vena helps" : b - v > 0.2 ? "  ▼ Vena hurts" : "";
  console.log(`  ${id.padEnd(40)} ${isNaN(b) ? "  -" : pct(b).padStart(4)} → ${isNaN(v) ? "  -" : pct(v).padStart(4)}${mark}`);
}

const header = Object.keys(rows[0]!).join(",");
writeFileSync(resolve(dir, "scores.csv"), [header, ...rows.map((r) => Object.values(r).join(","))].join("\n"));
console.log(`\nPer-run scores written to ${resolve(dir, "scores.csv")}`);
