/**
 * command.ts — real values from running any Bun command with probes on a
 * trace: a server you send requests to, a script, `bun run dev`.
 *
 * The command runs as you'd type it, in the project folder, with its normal
 * output. Bun is told to load preload.ts first through BUN_OPTIONS, which
 * every bun it starts inherits, so `bun run dev` and the bun it starts both
 * get the probes, and nothing in the project changes.
 *
 * It ends when the command does, or when you say you're done (then it's
 * stopped). Each bun process writes its own snapshot of what it saw; they're
 * added up here.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { TraceView } from "../query/view";
import type { Saved } from "./preload";
import { planFor, type StepValues, type ValuesRun } from "./run";

export type CommandOptions = {
    /** Told the command is running; resolves when the person is done. Not
     *  called if the command finishes first. */
    wait: () => Promise<void>;
};

export type CommandRun = ValuesRun & {
    /** Values in the order they happened, per process: step, nth, when, preview. */
    events: { pid: number; step: string; n: number; at: number; value: string }[];
    /** The command finished on its own (rather than being stopped). */
    finished: boolean;
    exitCode?: number | null;
};

/** Every snapshot the processes wrote, added up. */
function readSnapshots(dir: string): { values: Saved["values"]; placed: Set<string>; missed: Map<string, string>; events: CommandRun["events"] } {
    const values: Saved["values"] = {};
    const placed = new Set<string>();
    const missed = new Map<string, string>();
    const events: CommandRun["events"] = [];
    if (!existsSync(dir)) return { values, placed, missed, events };
    for (const name of readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        let saved: Saved;
        try { saved = JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { continue; }
        for (const [step, r] of Object.entries(saved.values)) {
            const into = (values[step] ??= { count: 0, samples: [] });
            into.count += r.count;
            for (const s of r.samples) if (into.samples.length < 5 && !into.samples.includes(s)) into.samples.push(s);
        }
        saved.placed.forEach((p) => placed.add(p));
        saved.missed.forEach((m) => missed.set(m.id, m.why));
        for (const [step, n, at, value] of saved.events ?? []) events.push({ pid: saved.pid ?? 0, step, n, at, value });
    }
    events.sort((a, b) => a.at - b.at);
    return { values, placed, missed, events };
}

export async function runCommand(view: TraceView, root: string, command: string, options: CommandOptions): Promise<CommandRun> {
    const plan = planFor(view);
    const run: CommandRun = { byStep: new Map(), command, ms: 0, events: [], finished: false };
    if (plan.size === 0) {
        run.error = "none of these steps can be watched (only variables, parameters, catch blocks and returns can)";
        return run;
    }

    const dir = mkdtempSync(join(tmpdir(), "vena-run-"));
    const out = join(dir, "values");
    const planPath = join(dir, "plan.json");
    writeFileSync(planPath, JSON.stringify({ out, files: Object.fromEntries(plan) }));
    mkdirSync(out);

    const preload = join(import.meta.dir, "preload.ts");
    const started = performance.now();
    const child = Bun.spawn(["sh", "-c", command], {
        cwd: root,
        env: {
            ...process.env,
            // `--preload=` with the `=`: the spaced form breaks `bun run <script>`.
            BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} --preload=${preload}`.trim(),
            VENA_VALUES_PLAN: planPath,
            VENA_VALUES_MODE: "run",
        },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
    });
    try {
        const exited = child.exited.then((code) => ({ finished: true as const, code }));
        const done = options.wait().then(() => ({ finished: false as const, code: null }));
        const first = await Promise.race([exited, done]);
        run.finished = first.finished;
        run.exitCode = first.code;
        // Let the processes write what they saw last, then stop them.
        if (!first.finished) await Bun.sleep(400);
        run.ms = performance.now() - started;
        const seen = readSnapshots(out);
        if (!first.finished) {
            // Every bun that loaded the preload wrote its pid into a file name;
            // stop those too, not only the shell.
            const pids = readdirSync(out).map((n) => Number(n.replace(/\.json$/, ""))).filter(Number.isFinite);
            for (const pid of [child.pid, ...pids]) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
            await Promise.race([child.exited, Bun.sleep(2000)]);
            for (const pid of [child.pid, ...pids]) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
        }

        run.events = seen.events;
        for (const probes of plan.values()) {
            for (const probe of probes) {
                const recorded = seen.values[probe.id];
                const step: StepValues = recorded ? { kind: "recorded", count: recorded.count, samples: recorded.samples }
                    : seen.placed.has(probe.id) ? { kind: "never" }
                    : seen.missed.has(probe.id) ? { kind: "missed", why: seen.missed.get(probe.id)! }
                    // The file was never loaded while the command ran.
                    : { kind: "never" };
                run.byStep.set(probe.id, step);
            }
        }
        if (seen.placed.size === 0 && run.events.length === 0) {
            run.error = first.finished
                ? `the command finished${first.code ? ` with exit code ${first.code}` : ""} without loading any traced file (is it a bun command?)`
                : "no traced file was loaded while the command ran (is it a bun command, and did you use the code this trace goes through?)";
        }
        return run;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
