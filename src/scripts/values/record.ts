/**
 * record.ts — real values from using the app, for projects without tests to
 * run (or whose tests don't reach the code you care about).
 *
 *   1. start a collector on 127.0.0.1 (collector.ts);
 *   2. build the app with Vite, with probes on this trace's steps (vite.ts),
 *      into a folder of its own: the project's files and its usual build
 *      output are not touched;
 *   3. say how to run that build: load it as an unpacked extension, or open
 *      the page it is served at;
 *   4. wait while you use the app, then read back what went by.
 *
 * Vite only for now. What it records is whatever you did while it ran.
 */
import { existsSync, readFileSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, join, normalize } from "path";
import type { TraceView } from "../query/view";
import { startCollector, type Event } from "./collector";
import { planFor, type StepValues, type ValuesRun } from "./run";
import { venaValues } from "./vite";

export type RecordOptions = {
    /** Told what to do; resolves when the person is done using the app. */
    wait: (instructions: string[]) => Promise<void>;
};

export type RecordRun = ValuesRun & { events: Event[] };

/** Serve a built web app from `dir` (an extension is loaded instead). */
function serveStatic(dir: string): { url: string; stop: () => void } {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            const path = normalize(decodeURIComponent(new URL(request.url).pathname)).replace(/^(\.\.[/\\])+/, "");
            let file = join(dir, path);
            if (!file.startsWith(dir)) return new Response("not found", { status: 404 });
            if (!existsSync(file) || statSync(file).isDirectory()) file = join(dir, "index.html");
            return existsSync(file) ? new Response(Bun.file(file)) : new Response("not found", { status: 404 });
        },
    });
    return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

export async function recordValues(view: TraceView, root: string, options: RecordOptions): Promise<RecordRun> {
    const plan = planFor(view);
    const run: RecordRun = { byStep: new Map(), command: "vite build (with vena's probes)", ms: 0, events: [] };
    if (plan.size === 0) {
        run.error = "none of these steps can be watched (only variables, parameters, catch blocks and returns can)";
        return run;
    }
    let vite: { build: (config: object) => Promise<unknown> };
    try {
        vite = await import(Bun.resolveSync("vite", join(root, "/")));
    } catch {
        run.error = "this project doesn't have Vite installed; --record only supports Vite projects for now";
        return run;
    }

    const collector = startCollector();
    const outDir = join(tmpdir(), "vena-record", basename(root));
    const { plugin, report } = venaValues(plan, collector.url);
    const started = performance.now();
    let site: { url: string; stop: () => void } | undefined;
    try {
        try {
            await vite.build({ root, logLevel: "warn", build: { outDir, emptyOutDir: true }, plugins: [plugin] });
        } catch (error) {
            run.error = `the Vite build failed: ${(error as Error).message.split("\n")[0]}`;
            return run;
        }
        const manifestPath = join(outDir, "manifest.json");
        const isExtension = existsSync(manifestPath) && (() => {
            try { return typeof JSON.parse(readFileSync(manifestPath, "utf8")).manifest_version === "number"; } catch { return false; }
        })();
        const instructions = isExtension
            ? [
                `Built a copy of the extension with probes in it:`,
                `  ${outDir}`,
                `In Chrome: open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick that folder.`,
                `(If the normal version is installed too, turn it off for now so only this copy runs.)`,
                `Then use the extension the way you normally would.`,
            ]
            : (() => {
                site = serveStatic(outDir);
                return [`Built the app with probes in it, and serving it at:`, `  ${site.url}`, `Open it and use it the way you normally would.`];
            })();
        await options.wait(instructions);
        run.ms = performance.now() - started;

        const values = collector.values();
        run.events = collector.events();
        for (const probes of plan.values()) {
            for (const probe of probes) {
                const recorded = values[probe.id];
                const step: StepValues = recorded ? { kind: "recorded", count: recorded.count, samples: recorded.samples }
                    : report.missed.has(probe.id) && !report.placed.has(probe.id) ? { kind: "missed", why: report.missed.get(probe.id)! }
                    : report.placed.has(probe.id) ? { kind: "never" }
                    : { kind: "missed", why: "that file isn't part of the build" };
                run.byStep.set(probe.id, step);
            }
        }
        return run;
    } finally {
        site?.stop();
        collector.stop();
    }
}
