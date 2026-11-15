import { readFileSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";

export const BENCH_DIR = import.meta.dir;
export const REPOS_DIR = resolve(BENCH_DIR, "repos");
export const GRAPHS_DIR = resolve(BENCH_DIR, "graphs");
export const RESULTS_DIR = resolve(BENCH_DIR, "results");

export type RepoConfig = { url: string; commit: string } | { path: string };

export type Question = {
  id: string;
  repo: string;
  /**
   * Starting point as `file:line`, relative to the repo root. Optional: harder
   * questions leave it out, so the agent has to find the starting point itself.
   */
  target?: string;
  direction: "forward" | "back";
  question: string;
  difficulty?: "easy" | "medium" | "hard";
  /** Locations a correct answer must include (`file:line`, repo-relative). */
  required: string[];
  /** Locations that are fine to list but not required (not counted as wrong). */
  acceptable?: string[];
  notes?: string;
};

export const CONDITIONS = ["baseline", "vena"] as const;
export type Condition = (typeof CONDITIONS)[number];

export function loadRepos(): Record<string, RepoConfig> {
  const raw = JSON.parse(readFileSync(resolve(BENCH_DIR, "repos.json"), "utf8"));
  delete raw._comment;
  return raw;
}

/** Reads questions.json, or another file passed as `--questions path`. */
export function loadQuestions(): Question[] {
  const i = process.argv.indexOf("--questions");
  const file = i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]!) : resolve(BENCH_DIR, "questions.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function repoDir(name: string, config: RepoConfig): string {
  if ("path" in config) return isAbsolute(config.path) ? config.path : resolve(BENCH_DIR, config.path);
  return resolve(REPOS_DIR, name);
}

export function graphPath(name: string): string {
  return resolve(GRAPHS_DIR, `${name}.json`);
}

/** Normalise `./src/a.ts:12` / `src\a.ts:12` to `src/a.ts:12`. Returns null if it isn't `file:line`. */
export function normaliseLocation(loc: string): { file: string; line: number } | null {
  const match = loc.trim().match(/^(.*):(\d+)$/);
  if (!match) return null;
  const file = match[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
  return { file, line: Number(match[2]) };
}
