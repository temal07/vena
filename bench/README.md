# Vena agent benchmark

Does giving an AI coding agent Vena make it better at data-flow questions?
This runs Claude Code headless on the same questions twice:

- **baseline**: Claude Code with Read, Grep and Glob only.
- **vena**: the same, plus Bash limited to `vena-trace` and a short note on how to use it.

Each answer is a list of `file:line` locations. It is graded against answers you write by hand, and each run's cost, time and turn count are recorded.

## Steps

1. **Add repos** to `repos.json`: a git URL pinned to a commit, or a local path.
2. **Build graphs:** `bun bench/setup.ts` clones repos and writes `graphs/<repo>.json`.
3. **Write questions** in `questions.json` (see below). This is the part that decides whether the results mean anything.
4. **Check the plan:** `bun bench/run.ts --dry-run` shows how many runs it will do and the exact `claude` command.
5. **Run:** `bun bench/run.ts --name first-try`. Re-running with the same name resumes.
6. **Score:** `bun bench/score.ts first-try`.

Options for `run.ts`: `--trials 3` (runs per question per condition; agents vary between runs), `--model opus`, `--budget 1` (max $ per run), `--parallel 2`, `--only id1,id2`, `--conditions baseline,vena`, `--questions other.json`.

**Cost:** runs use your Claude Code login (`ANTHROPIC_API_KEY` is removed for these runs). 30 questions × 2 conditions × 3 trials = 180 runs. Try one question with `--only` first to see what a run costs on your model.

## Open models

`run-open.ts` runs the same questions on open models: OpenCode drives a model on OpenRouter, with the same tools (read, grep, glob, plus `vena-trace` only in the vena condition) and the same prompt (`prompts.ts`). Results go in the same format, so `score.ts` scores them unchanged.

1. Put your OpenRouter key in `bench/.openrouter-key` (one line, git-ignored), or set `OPENROUTER_API_KEY`.
2. `bun bench/run-open.ts --model openrouter/z-ai/glm-5.3 --questions bench/questions-deep.json --trials 3`
3. `bun bench/score.ts <run name> --questions bench/questions-deep.json`

OpenCode runs with a clean environment and its own home folder, so it can't see other keys, logins or settings on the machine. It stops starting new runs once the total cost passes `--max-spend` (default $15). One difference from Claude Code: OpenCode can't enforce a JSON answer, so the model is asked to end with one, and a run without it counts as failed.

## Writing questions

```json
{
  "id": "hono-res-back",
  "repo": "hono",
  "target": "src/compose.ts:38",
  "direction": "back",
  "question": "Where can the value of `res` at src/compose.ts:38 come from?",
  "difficulty": "hard",
  "required": ["src/compose.ts:40", "src/compose.ts:52"],
  "acceptable": ["src/compose.ts:17"],
  "notes": "Path goes through the onError callback."
}
```

- **`required`**: every location a correct answer must name. Missing ones lower **recall**.
- **`acceptable`**: locations that are fine to name but not needed. Naming anything outside `required` + `acceptable` lowers **precision**.
- **Location format**: repo-relative `file:line` at the line where the variable, parameter, field or function holding the value is declared (the agent is told the same). A question can set its own rule in its text (e.g. "report the line of each `set` call"). Scoring allows ±1 line (`--tolerance`), and each reported location counts toward at most one required entry.
- **Alternatives**: a required entry like `"src/a.ts:498|src/a.ts:502"` is satisfied by either line. Use it when two lines are equally right (a property and its arrow function).
- **Review answers** with `bun bench/check.ts`. It prints the code at every location and flags ones that don't exist.

### Rules that keep the test fair

1. **Write answers by reading the code, not from `vena-trace`.** If Vena's output is the answer key, the test only checks whether the agent agrees with Vena, and every Vena gap becomes "correct". You can use Vena to find candidate questions, but check each answer by hand, especially `~inferred` hops and paths Vena misses.
2. **Mix difficulties.** About a third each:
   - *easy*: one file, direct assignments
   - *medium*: across files, through function calls and returns
   - *hard*: callbacks, aliasing, re-exports, async, framework code (React props, DI, ORMs)
   Vena only matters if it wins on hard questions, so you need enough of them.
3. **Include questions Vena gets wrong or can't answer** (e.g. flow through object fields, which isn't supported yet). Otherwise the result is biased toward Vena.
4. **Prefer open-source repos for results you'll show others.** Your own projects are faster to write answers for, but outsiders can't check them.
5. **Pin commits**, or line numbers drift and answers go stale.

## Reading the results

`score.ts` prints recall, precision, the share of fully correct answers, and average cost, time and turns, overall and per difficulty, then each question's recall with and without Vena (▲/▼ where the gap is over 20 points).

What would count as evidence:
- **Vena matters for agents** if hard-question recall is clearly higher with Vena across trials, or the same accuracy at clearly lower cost or time.
- **The agent angle is weak** if the baseline already scores around 90% on hard questions.

With ~30 questions, small differences (a few points) are noise. Look for large, consistent gaps.
