/**
 * collector.ts — a small server on 127.0.0.1 that receives what recorders
 * (recorder.ts) see while an app runs. Local only: it listens on the loopback
 * address, so nothing outside this machine can reach it, and nothing it gets
 * is sent anywhere.
 *
 * Every program the app runs as (each tab, the popup, a service worker) sends
 * its own running counts and samples; this adds them up by step.
 */
import type { Recorded } from "./preload";

const MAX_SAMPLES = 5;

/** One value seen, in order: step, nth time in its context, when, preview. */
export type Event = { step: string; context: string; n: number; at: number; value: string };

export type Collector = {
    url: string;
    /** Steps seen so far: total count and the first few distinct values. */
    values(): Record<string, Recorded>;
    /** Every sampled value, in the order it arrived. */
    events(): Event[];
    stop(): void;
};

/** Where recorders report to. Fixed, so an app built for recording keeps
 *  working across runs without a rebuild; a free port if it's taken. */
export const COLLECTOR_PORT = 47410;

export function startCollector(): Collector {
    const counts = new Map<string, Map<string, number>>(); // step -> context -> count
    const samples = new Map<string, string[]>();
    const events: Event[] = [];
    // Pages on the internet asking a local address need these, or the browser
    // blocks the request (CORS, and Chrome's private network access check).
    const headers = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-allow-private-network": "true",
    };
    const handler = async (request: Request) => {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
        if (request.method !== "POST") return new Response("vena collector", { headers });
        try {
            const batch = JSON.parse(await request.text()) as {
                context: string;
                counts: Record<string, number>;
                samples: [string, number, number, string][];
            };
            for (const [step, n] of Object.entries(batch.counts)) {
                const byContext = counts.get(step) ?? counts.set(step, new Map()).get(step)!;
                byContext.set(batch.context, Math.max(n, byContext.get(batch.context) ?? 0));
            }
            for (const [step, n, at, value] of batch.samples) {
                events.push({ step, context: batch.context, n, at, value });
                const list = samples.get(step) ?? samples.set(step, []).get(step)!;
                if (list.length < MAX_SAMPLES && !list.includes(value)) list.push(value);
            }
        } catch {
            return new Response("bad batch", { status: 400, headers });
        }
        return new Response(null, { status: 204, headers });
    };
    let server: ReturnType<typeof Bun.serve>;
    try {
        server = Bun.serve({ hostname: "127.0.0.1", port: COLLECTOR_PORT, fetch: handler });
    } catch {
        server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    }
    return {
        url: `http://127.0.0.1:${server.port}/`,
        values: () => Object.fromEntries([...counts].map(([step, byContext]) => [
            step,
            { count: [...byContext.values()].reduce((a, b) => a + b, 0), samples: samples.get(step) ?? [] },
        ])),
        events: () => [...events],
        stop: () => server.stop(true),
    };
}
