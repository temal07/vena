#!/usr/bin/env bun
/**
 * Clones each git repo in repos.json at its pinned commit, then builds a Vena graph
 * for every repo into bench/graphs/<name>.json.
 *
 * Usage: bun bench/setup.ts [repoName ...]
 */
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { BENCH_DIR, GRAPHS_DIR, REPOS_DIR, graphPath, loadRepos, repoDir } from "./lib";

const FLOW = resolve(BENCH_DIR, "../src/scripts/flow.ts");

function run(cmd: string, args: string[], cwd: string) {
  const result = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed in ${cwd}`);
}

const repos = loadRepos();
const only = process.argv.slice(2);
mkdirSync(REPOS_DIR, { recursive: true });
mkdirSync(GRAPHS_DIR, { recursive: true });

for (const [name, config] of Object.entries(repos)) {
  if (only.length && !only.includes(name)) continue;
  const dir = repoDir(name, config);

  if ("url" in config) {
    if (!/^[0-9a-f]{7,40}$/i.test(config.commit)) {
      console.error(`Skipping ${name}: set "commit" in repos.json to a commit SHA first.`);
      continue;
    }
    if (!existsSync(dir)) run("git", ["clone", "--filter=blob:none", config.url, dir], BENCH_DIR);
    run("git", ["checkout", "--quiet", config.commit], dir);
  } else if (!existsSync(dir)) {
    console.error(`Skipping ${name}: ${dir} does not exist.`);
    continue;
  }

  console.log(`\nBuilding Vena graph for ${name}...`);
  run("bun", [FLOW, graphPath(name)], dir);
}
