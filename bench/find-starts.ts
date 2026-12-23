#!/usr/bin/env bun
/**
 * Offline check for `vena-trace "<question>"`: for each bench question, does
 * the right starting point come back, and how high? No model calls.
 *
 *   bun bench/find-starts.ts [--repo outline] [--sizes]
 *
 * Questions without a `target` (the deep and hard sets) are checked against
 * the labels in starts.json. Questions with one are checked twice: as written,
 * where the address is in the text, and with the address taken out.
 * `--sizes` also runs the CLI on every question and reports how long its
 * answer is (agents' tools cut output at about 30 KB).
 *
 * Resurface is private: its rows show ranks, never addresses or code.
 */
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { BENCH_DIR, graphPath, type Question } from "./lib";
import { indexGraph, type Graph } from "../src/scripts/query/graph";
import { ASK_LIMIT, isClear, rankStarts, startAddress } from "../src/scripts/query/ask";

const PRIVATE = new Set(["resurface"]);
const option = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const onlyRepo = option("repo");
const sizes = process.argv.includes("--sizes");
/** `--show <id>`: print that question's top matches with their scores. */
const showId = option("show");

type Case = { id: string; set: string; repo: string; question: string; direction: "forward" | "backward"; labels: string[] };

const labels: Record<string, string[]> = JSON.parse(readFileSync(resolve(BENCH_DIR, "starts.json"), "utf8"));
const cases: Case[] = [];
for (const [file, set] of [["questions.json", "standard"], ["questions-deep.json", "deep"], ["questions-hard.json", "hard"]] as const) {
  for (const q of JSON.parse(readFileSync(resolve(BENCH_DIR, file), "utf8")) as Question[]) {
    if (onlyRepo && q.repo !== onlyRepo) continue;
    const direction = q.direction === "back" ? "backward" : "forward";
    if (q.target) {
      const at = q.target.match(/^(.*?):(\d+)/)!;
      const label = `${at[1]}:${at[2]}`;
      cases.push({ id: q.id, set: "standard", repo: q.repo, question: q.question, direction, labels: [label] });
      const bare = q.question.replace(/\s*\(?\b[\w./@-]+\.[cm]?[jt]sx?:\d+(?::[\w$#]+)?\)?/g, "");
      cases.push({ id: q.id, set: "no-address", repo: q.repo, question: bare, direction, labels: [label] });
    } else {
      if (!labels[q.id]) throw new Error(`No label in starts.json for ${q.id}`);
      cases.push({ id: q.id, set, repo: q.repo, question: q.question, direction, labels: labels[q.id]! });
    }
  }
}

const graphs = new Map<string, { graph: Graph; index: ReturnType<typeof indexGraph> }>();
async function load(repo: string) {
  if (!graphs.has(repo)) {
    const graph = (await Bun.file(graphPath(repo)).json()) as Graph;
    graphs.set(repo, { graph, index: indexGraph(graph) });
  }
  return graphs.get(repo)!;
}

type Row = Case & { rank?: number; clear: boolean; top?: string; ms: number; bytes?: number };
const rows: Row[] = [];
for (const c of cases) {
  const { graph, index } = await load(c.repo);
  // A label must be somewhere a trace can start: a value declared there, or a line a flow passes through.
  for (const label of c.labels) {
    const [file, line] = [label.slice(0, label.lastIndexOf(":")), Number(label.slice(label.lastIndexOf(":") + 1))];
    const inFile = (f: string) => relative(graph.root, f) === file;
    const ok = graph.nodes.some((n) => inFile(n.file) && n.line === line)
      || graph.edges.some((e) => e.occurrences.some((o) => inFile(o.file) && o.line === line));
    if (!ok) console.warn(`warning: label ${label} for ${c.id} has nothing to trace from`);
  }
  const started = performance.now();
  const ranked = rankStarts(graph, index, c.question, { direction: c.direction });
  const ms = performance.now() - started;
  const hit = ranked.findIndex((s) => c.labels.includes(`${relative(graph.root, s.file)}:${s.line}`));
  if (showId === c.id && !PRIVATE.has(c.repo)) {
    console.log(`\n${c.id} [${c.set}] labels ${c.labels.join(" ")}; right start at rank ${hit + 1 || "-"}`);
    for (const [i, s] of ranked.slice(0, 8).entries()) console.log(`  ${i + 1}. ${s.score.toFixed(1).padStart(5)} ${startAddress(graph, s)} — ${s.matched.join(", ")}`);
    if (hit >= 8) console.log(`  ${hit + 1}. ${ranked[hit]!.score.toFixed(1).padStart(5)} ${startAddress(graph, ranked[hit]!)} — ${ranked[hit]!.matched.join(", ")}`);
  }
  const clear = isClear(ranked);
  rows.push({ ...c, rank: hit === -1 ? undefined : hit + 1, clear, top: ranked[0] && startAddress(graph, ranked[0]), ms });
}

if (sizes) {
  const cli = resolve(BENCH_DIR, "../src/scripts/query/cli.ts");
  for (const row of rows) {
    const args = ["bun", cli, row.question, graphPath(row.repo), "--plain", ...(row.direction === "backward" ? ["--back"] : [])];
    const run = Bun.spawnSync(args, { env: { ...process.env, NO_COLOR: "1" } });
    row.bytes = run.stdout.length;
  }
}

const pad = (s: string, n: number) => s.padEnd(n);
console.log(`${pad("question", 36)}${pad("set", 11)}${pad("rank", 6)}${pad("clear", 7)}${sizes ? pad("bytes", 8) : ""}top match`);
for (const row of rows) {
  const rank = row.rank === undefined ? "-" : String(row.rank);
  const top = PRIVATE.has(row.repo) ? "(private)" : row.top ?? "(none)";
  console.log(`${pad(row.id, 36)}${pad(row.set, 11)}${pad(rank, 6)}${pad(row.clear ? "yes" : "", 7)}${sizes ? pad(String(row.bytes ?? ""), 8) : ""}${top}`);
}

console.log(`\nRight start in the top 1 / top ${ASK_LIMIT}, and how often a clear first match was right:`);
for (const set of ["deep", "hard", "standard", "no-address"]) {
  const rs = rows.filter((r) => r.set === set);
  if (!rs.length) continue;
  const top1 = rs.filter((r) => r.rank === 1).length;
  const top5 = rs.filter((r) => r.rank !== undefined && r.rank <= ASK_LIMIT).length;
  const clear = rs.filter((r) => r.clear);
  console.log(`  ${pad(set, 11)} ${rs.length} questions: top 1 ${top1}, top ${ASK_LIMIT} ${top5} (${Math.round((100 * top5) / rs.length)}%); clear ${clear.length}, right ${clear.filter((r) => r.rank === 1).length}`);
}
const both = rows.filter((r) => r.set === "deep" || r.set === "hard");
if (both.length) {
  const top5 = both.filter((r) => r.rank !== undefined && r.rank <= ASK_LIMIT).length;
  console.log(`  deep+hard   ${both.length} questions: top ${ASK_LIMIT} ${top5} (${Math.round((100 * top5) / both.length)}%) — the check before the CLI is 80%`);
}
console.log(`  slowest match: ${Math.max(...rows.map((r) => r.ms)).toFixed(0)} ms (first question per repo includes preparing the graph)`);
if (sizes) console.log(`  largest answer: ${Math.max(...rows.map((r) => r.bytes ?? 0))} bytes (cap 20,000)`);
