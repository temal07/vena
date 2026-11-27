/**
 * preload.ts — loaded into a Bun process by `vena-trace --values` (a `bun test`
 * run) or `--run` (any command: a server, a script). It never runs on its own.
 *
 * As the process imports the files a trace passes through, it rewrites them in
 * memory with probes (instrument.ts); the files on disk are not touched. Each
 * probe records a short preview of the value that went by (preview.ts), and
 * the first few values of each step in order (for following one run).
 *
 * Where it writes what it saw depends on the mode (VENA_VALUES_MODE):
 *   test  once, when every test file has run (a global afterAll; bun test
 *         doesn't run exit handlers);
 *   run   a snapshot whenever something changed, a few times a second, and
 *         on exit, one file per process: a command can start several (`bun
 *         run dev` starts another bun), and a server may be stopped at any
 *         time, so nothing waits for the end.
 *
 * The plan comes in through VENA_VALUES_PLAN, a JSON file:
 *   { out: string, files: { [absolute path]: Probe[] } }
 * In run mode `out` is a folder.
 */
import { plugin } from "bun";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { instrument, RECORDER, type Probe } from "./instrument";
import { preview } from "./preview";

/** Distinct values kept per step, and how many to look at before settling. */
const MAX_SAMPLES = 5;
const MAX_LOOKED_AT = 200;
/** Values kept in order per step, for following one run. */
const MAX_EVENTS = 50;

export type Recorded = { count: number; samples: string[] };
export type Saved = {
    values: Record<string, Recorded>;
    placed: string[];
    missed: { id: string; why: string }[];
    /** In order: step, nth time, when (ms), preview. */
    events?: [string, number, number, string][];
    pid?: number;
};

const planPath = process.env.VENA_VALUES_PLAN;
if (planPath) {
    const plan: { out: string; files: Record<string, Probe[]> } = JSON.parse(readFileSync(planPath, "utf8"));
    const mode = process.env.VENA_VALUES_MODE === "run" ? "run" : "test";
    const saved: Saved = { values: {}, placed: [], missed: [], events: [], pid: process.pid };
    const looked = new Map<string, number>();
    let dirty = false;

    (globalThis as Record<symbol, unknown>)[RECORDER] = (id: string, value: unknown) => {
        try {
            const entry = (saved.values[id] ??= { count: 0, samples: [] });
            entry.count++;
            dirty = true;
            const n = looked.get(id) ?? 0;
            if (n < MAX_LOOKED_AT) {
                looked.set(id, n + 1);
                const needSample = entry.samples.length < MAX_SAMPLES;
                const needEvent = n < MAX_EVENTS;
                if (needSample || needEvent) {
                    const shown = preview(value);
                    if (needSample && !entry.samples.includes(shown)) entry.samples.push(shown);
                    if (needEvent) saved.events!.push([id, entry.count, Date.now(), shown]);
                }
            }
        } catch {
            // Recording must never change what the code does.
        }
        return value;
    };

    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const paths = Object.keys(plan.files);
    const loader = (path: string) => (/\.tsx$/.test(path) ? "tsx" : /\.ts$|\.mts$|\.cts$/.test(path) ? "ts" : /\.jsx$/.test(path) ? "jsx" : "js");
    if (paths.length > 0) {
        plugin({
            name: "vena-values",
            setup(build) {
                build.onLoad({ filter: new RegExp(`^(?:${paths.map(escape).join("|")})$`) }, async (args) => {
                    const code = await Bun.file(args.path).text();
                    const out = instrument(code, args.path, plan.files[args.path] ?? []);
                    saved.placed.push(...out.placed);
                    saved.missed.push(...out.missed);
                    dirty = true;
                    return { contents: out.code, loader: loader(args.path) };
                });
            },
        });
    }

    if (mode === "test") {
        const { afterAll } = await import("bun:test");
        afterAll(() => writeFileSync(plan.out, JSON.stringify(saved)));
    } else {
        const file = join(plan.out, `${process.pid}.json`);
        const write = () => {
            try { writeFileSync(file, JSON.stringify(saved)); } catch { /* the folder is gone: vena stopped */ }
        };
        setInterval(() => { if (dirty) { dirty = false; write(); } }, 250).unref();
        process.on("exit", write);
    }
}
