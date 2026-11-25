/**
 * preload.ts — loaded into a `bun test` run by `vena-trace --values` (through
 * `--preload`). It never runs on its own.
 *
 * As the tests import the files a trace passes through, it rewrites them in
 * memory with probes (instrument.ts); the files on disk are not touched. Each
 * probe records a short preview of the value that went by (preview.ts). When
 * every test file has run, it writes what it saw where run.ts said to.
 *
 * The plan comes in through VENA_VALUES_PLAN, a JSON file:
 *   { out: string, files: { [absolute path]: Probe[] } }
 */
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { instrument, RECORDER, type Probe } from "./instrument";
import { preview } from "./preview";

/** Distinct values kept per step, and how many to look at before settling. */
const MAX_SAMPLES = 5;
const MAX_LOOKED_AT = 200;

export type Recorded = { count: number; samples: string[] };
export type Saved = {
    values: Record<string, Recorded>;
    placed: string[];
    missed: { id: string; why: string }[];
};

const planPath = process.env.VENA_VALUES_PLAN;
if (planPath) {
    const plan: { out: string; files: Record<string, Probe[]> } = JSON.parse(readFileSync(planPath, "utf8"));
    const saved: Saved = { values: {}, placed: [], missed: [] };
    const looked = new Map<string, number>();

    (globalThis as Record<symbol, unknown>)[RECORDER] = (id: string, value: unknown) => {
        try {
            const entry = (saved.values[id] ??= { count: 0, samples: [] });
            entry.count++;
            const n = looked.get(id) ?? 0;
            if (entry.samples.length < MAX_SAMPLES && n < MAX_LOOKED_AT) {
                looked.set(id, n + 1);
                const shown = preview(value);
                if (!entry.samples.includes(shown)) entry.samples.push(shown);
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
                    return { contents: out.code, loader: loader(args.path) };
                });
            },
        });
    }

    afterAll(() => writeFileSync(plan.out, JSON.stringify(saved)));
}
