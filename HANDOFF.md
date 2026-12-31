# Handoff (2026-12-31)

Vena: TypeScript static data-flow engine (Bun). Repo `~/Desktop/vena`, GitHub `temal07/vena`.

## Covered so far
- Merged: #42 call ends, #43 JSX and createElement as calls, #44 MCP server (`src/scripts/mcp/server.ts`, bin `vena-mcp`), #45 older gaps, #46 workspace-package imports, #47 createElement children, #48 and #49 wrapper guess plus the Map bug fix. The README was updated on main for #42 and #43.
- Open: **PR #50** (branch `live-links`, worktree `~/Desktop/vena-live`). `analyse` is split into `readProject` and `linkProject`, and linking never writes into each file's records.
  - `VENA_FREEZE=1` freezes the records to prove this.
  - Graphs are byte-identical to main on Hono, Outline, Cal and Documenso. 527 tests pass.
- Timings: a full build takes 3 to 7 s on Hono, Outline and Cal. Linking alone takes about 1.5 to 2 s. Reading one file takes milliseconds.

## Next steps
1. Review and merge PR #50.
2. **Live graph** (Temir's goal): the graph updates as agents edit, with no rebuild, and every agent sees every other agent's edits.
   - One process per working folder.
   - It watches files, re-reads the changed file, and calls `linkProject` again.
   - Answers wait for pending edits and carry an "edits up to" stamp.
   - A half-written file keeps its last good version, marked stale.
   - A change to tsconfig or package.json means linking everything again.
   - Adding or deleting a file can change how *other* files read, because import resolution checks which files exist.
   - Pass mark: after any series of edits, the live graph equals a fresh build.
3. Update the README:
   - the "Works today" and "Not yet" lists for #44 to #48;
   - add `src/scripts/mcp/` to "Where things live".
4. Later:
   - Function nodes repeat full copies of their params and slots in `graph.json`, uses included. Only their file and start are ever read. Dropping the copies would shrink graphs, but it changes the format, so it is Temir's call.
   - Gaps the agents found and did not fix:
     - `compose(...)(c, next)`;
     - `.set` and `.add` on an imported object;
     - a key lost in `{ a, ...rest }`;
     - `ref` with forwardRef;
     - sub-package tsconfig aliases;
     - results used only inside an `if` show no dependents;
     - duplicate trace lines.
   - The `memory` branch (uncommitted, in `~/Desktop/vena`) is on hold.

## Rules
- Fixes are general rules: never name lists, never tuned to one repo. No silent gaps: every gap is either closed or labeled inferred or end.
- Ask before every commit, push or PR. Never merge. Stage explicit paths only, never git stash. The `~/Desktop/vena` checkout holds the owner's uncommitted files: leave them alone.
- Use `bun run test`, not bare `bun test`. Filter tsc output to `^src/`.
- Build big repos only through a lock that allows one build at a time and caps memory at 6 GB.
- Set pass marks before looking at results. Recompute bench numbers from the raw files.
- Use Vena on its own code, visibly: the vena_find and vena_trace tools, or the `vena-trace` CLI on a fresh graph of the branch. Graphs are snapshots, so rebuild after edits.
- Resurface: never modify it, and hide its addresses and code in reports.
- Keep explanations simple. Temir owns design decisions. Commits end with the Claude co-author line.
