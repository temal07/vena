#!/usr/bin/env bun
/**
 * Prints the code at every location in questions.json, so answers can be
 * reviewed by eye, and flags locations that don't exist or point at blank lines.
 *
 * Usage: bun bench/check.ts [--only id1,id2] [--questions file]
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadQuestions, loadRepos, normaliseLocation, repoDir } from "./lib";

const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1]!.split(",") : [];
const repos = loadRepos();
const fileCache = new Map<string, string[] | null>();
let problems = 0;

function lineAt(root: string, loc: string): string {
  const parsed = normaliseLocation(loc);
  if (!parsed) return "!! not file:line";
  const path = resolve(root, parsed.file);
  if (!fileCache.has(path)) fileCache.set(path, existsSync(path) ? readFileSync(path, "utf8").split("\n") : null);
  const lines = fileCache.get(path);
  if (!lines) return "!! file not found";
  const text = lines[parsed.line - 1];
  if (text === undefined) return "!! line past end of file";
  if (!text.trim()) return "!! blank line";
  return text.trim().slice(0, 110);
}

for (const q of loadQuestions()) {
  if (only.length && !only.includes(q.id)) continue;
  const config = repos[q.repo];
  if (!config) { console.log(`!! ${q.id}: unknown repo ${q.repo}`); problems++; continue; }
  const root = repoDir(q.repo, config);
  console.log(`\n${q.id} [${q.difficulty ?? "unrated"}, ${q.direction}]\n  ${q.question}`);
  const show = (label: string, loc: string) => {
    for (const alt of loc.split("|")) {
      const text = lineAt(root, alt);
      if (text.startsWith("!!")) problems++;
      console.log(`  ${label} ${alt.padEnd(42)} ${text}`);
    }
  };
  if (q.target) show("start   ", q.target);
  q.required.forEach((l) => show("required", l));
  (q.acceptable ?? []).forEach((l) => show("ok      ", l));
}

console.log(problems ? `\n${problems} problem(s) found.` : "\nAll locations exist.");
process.exit(problems ? 1 : 0);
