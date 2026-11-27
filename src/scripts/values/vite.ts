/**
 * vite.ts — a Vite plugin that puts probes into the files a trace passes
 * through, for an app built or served by Vite (a web app, a browser extension,
 * and in time Vitest test runs).
 *
 * Each traced file gets its probes (instrument.ts) and one extra import at the
 * very start of its first line, of a small module holding the recorder
 * (recorder.ts). An import rather than inline code, so no line moves and no
 * `eval` is needed, which browser extensions don't allow.
 *
 * It runs before every other plugin (`enforce: "pre"`), so it sees the source
 * as written, before TypeScript is compiled away.
 */
import { existsSync, realpathSync } from "fs";
import { instrument, type Probe } from "./instrument";
import { recorderSource } from "./recorder";

const RECORDER_ID = "virtual:vena-recorder";
const RESOLVED = "\0vena-recorder";

export type ProbeReport = { placed: Set<string>; missed: Map<string, string> };

export function venaValues(plan: Map<string, Probe[]>, endpoint: string): { plugin: object; report: ProbeReport } {
    const report: ProbeReport = { placed: new Set(), missed: new Map() };
    const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
    const plugin = {
        name: "vena-values",
        enforce: "pre" as const,
        resolveId(id: string) {
            return id === RECORDER_ID ? RESOLVED : null;
        },
        load(id: string) {
            return id === RESOLVED ? recorderSource(endpoint) : null;
        },
        transform(code: string, id: string) {
            const path = id.split("?")[0]!;
            if (path.startsWith("\0")) return null;
            const probes = plan.get(real(path));
            if (!probes) return null;
            const out = instrument(code, path, probes);
            out.placed.forEach((step) => report.placed.add(step));
            out.missed.forEach((m) => report.missed.set(m.id, m.why));
            if (out.placed.length === 0) return null;
            return { code: `import ${JSON.stringify(RECORDER_ID)}; ${out.code}`, map: null };
        },
    };
    return { plugin, report };
}
