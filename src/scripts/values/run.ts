/**
 * run.ts — real values for a trace: decide which steps can be watched, run the
 * project's tests with probes on those steps, and read back what went by.
 *
 * Bun only for now: tests run as `bun test` with preload.ts loaded. The
 * project's own `package.json` test script is used when it is a `bun test`
 * command, so `"test": "bun test ./src/tests"` runs just those tests.
 *
 * Collected on demand, for the steps of one trace, and thrown away after:
 * nothing is stored, and nothing on disk changes.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { GraphNode } from "../query/graph";
import type { Hop, TraceView } from "../query/view";
import type { Probe } from "./instrument";
import type { Recorded, Saved } from "./preload";

/** What a step of the trace showed when the tests ran. */
export type StepValues =
    | { kind: "recorded"; count: number; samples: string[] }
    /** Watched, and the tests never got there. */
    | { kind: "never" }
    /** Couldn't be watched (the probe found no spot). */
    | { kind: "missed"; why: string };

export type ValuesRun = {
    /** By step: "start", "part:<i>", or a hop's key. Steps vena can't watch
     *  (functions, classes, fields, imports) have no entry. */
    byStep: Map<string, StepValues>;
    /** The command that ran, as you'd type it. */
    command: string;
    ms: number;
    /** `317 pass, 0 fail`, when the runner said so. */
    tests?: string;
    /** Set when no values came back at all. */
    error?: string;
};

/** What to watch for one node: its declaration, its parameter, or a catch. */
function probeFor(node: GraphNode, id: string): Probe | undefined {
    switch (node.kind) {
        case "variable": return { id, name: node.name, kind: "decl", line: node.line };
        case "param": return { id, name: node.name, kind: "param", line: node.line };
        case "catch": return { id, name: node.name, kind: "catch", line: node.line };
        default: return undefined;
    }
}

/** Every step of the view that can be watched, by file. */
export function planFor(view: TraceView): Map<string, Probe[]> {
    const files = new Map<string, Probe[]>();
    const add = (file: string, probe: Probe | undefined) => {
        if (!probe) return;
        const real = existsSync(file) ? realpathSync(file) : file;
        (files.get(real) ?? files.set(real, []).get(real)!).push(probe);
    };
    add(view.start.file, probeFor(view.start, "start"));
    view.madeFrom?.parts.forEach((part, i) => add(part.node.file, probeFor(part.node, `part:${i}`)));
    const visit = (hop: Hop) => {
        // Forward, a value leaving a function: watch what those returns give
        // back. Anything else: the node itself.
        if (hop.returned && view.direction === "forward" && hop.node.kind === "function") {
            add(hop.node.file, { id: hop.key, name: hop.node.name, kind: "return", line: hop.node.line, lines: hop.returnLines ?? [hop.line] });
        } else {
            add(hop.node.file, probeFor(hop.node, hop.key));
        }
        hop.children.forEach(visit);
    };
    view.hops.forEach(visit);
    return files;
}

/** `bun test` plus the arguments of the project's own `bun test` script, if it has one. */
export function testArgs(root: string): string[] {
    try {
        const script: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.scripts?.test;
        const match = typeof script === "string" ? script.trim().match(/^bun\s+test(?:\s+(.*))?$/) : null;
        if (match) return ["test", ...(match[1] ? match[1].split(/\s+/) : [])];
    } catch {
        // No package.json, or not JSON: plain `bun test`.
    }
    return ["test"];
}

const TIMEOUT_MS = 5 * 60_000;

export async function collectValues(view: TraceView, root: string): Promise<ValuesRun> {
    const plan = planFor(view);
    const args = testArgs(root);
    const command = `bun ${args.join(" ")}`;
    const run: ValuesRun = { byStep: new Map(), command, ms: 0 };
    if (plan.size === 0) {
        run.error = "none of these steps can be watched (only variables, parameters, catch blocks and returns can)";
        return run;
    }

    const dir = mkdtempSync(join(tmpdir(), "vena-values-"));
    const out = join(dir, "values.json");
    const planPath = join(dir, "plan.json");
    writeFileSync(planPath, JSON.stringify({ out, files: Object.fromEntries(plan) }));

    const started = performance.now();
    try {
        const child = Bun.spawn([process.execPath, args[0]!, "--preload", join(import.meta.dir, "preload.ts"), ...args.slice(1)], {
            cwd: root,
            env: { ...process.env, VENA_VALUES_PLAN: planPath },
            stdout: "pipe",
            stderr: "pipe",
        });
        const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
        const [, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        clearTimeout(timer);
        run.ms = performance.now() - started;
        const pass = stderr.match(/^\s*(\d+) pass\s*$/m)?.[1];
        const fail = stderr.match(/^\s*(\d+) fail\s*$/m)?.[1];
        if (pass !== undefined || fail !== undefined) run.tests = `${pass ?? 0} pass, ${fail ?? 0} fail`;

        if (!existsSync(out)) {
            const last = stderr.trim().split("\n").filter(Boolean).slice(-3).join(" / ");
            run.error = child.signalCode ? `the tests took longer than ${TIMEOUT_MS / 60_000} minutes and were stopped`
                : `the test run ended without saving values${last ? `: ${last}` : ""}`;
            return run;
        }
        const saved: Saved = JSON.parse(readFileSync(out, "utf8"));
        const placed = new Set(saved.placed);
        const missed = new Map(saved.missed.map((m) => [m.id, m.why]));
        for (const probes of plan.values()) {
            for (const probe of probes) {
                const recorded: Recorded | undefined = saved.values[probe.id];
                run.byStep.set(probe.id,
                    recorded ? { kind: "recorded", count: recorded.count, samples: recorded.samples }
                    : placed.has(probe.id) ? { kind: "never" }
                    : missed.has(probe.id) ? { kind: "missed", why: missed.get(probe.id)! }
                    // The file was never loaded by any test.
                    : { kind: "never" });
            }
        }
        return run;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
