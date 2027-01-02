/**
 * serve.ts — the `vena-flow` page with its question box, served to this
 * computer only.
 *
 * Asking spends the person's Claude usage and shows their code, so nothing but
 * the page itself may: the address holds a secret made for this run, and a
 * request has to name this computer as its host, which a web page elsewhere
 * can't arrange.
 */
import { randomBytes } from "crypto";
import { askClaude, type AskOptions } from "./assistant";
import type { Overview } from "./build";
import { formatOverviewHtml } from "./html";

const MAX_QUESTION = 2000;

export function serveOverview(overview: Overview, options: Pick<AskOptions, "model" | "command"> = {}) {
    const secret = randomBytes(16).toString("hex");
    const page = formatOverviewHtml(overview, { ask: true });
    /** Conversations started from this page: the only ones it may go on with. */
    const sessions = new Set<string>();
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request, server) {
            const url = new URL(request.url);
            if (request.headers.get("host") !== `127.0.0.1:${server.port}`) return new Response("Not found", { status: 404 });
            if (request.method === "GET" && url.pathname === `/${secret}/`) {
                return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
            }
            if (request.method !== "POST" || url.pathname !== `/${secret}/ask`) return new Response("Not found", { status: 404 });
            let body: any;
            try { body = await request.json(); } catch { /* answered below */ }
            const question = typeof body?.question === "string" ? body.question.trim().slice(0, MAX_QUESTION) : "";
            if (!question) return new Response("A question is needed", { status: 400 });
            // An answer takes longer than a server normally waits.
            server.timeout(request, 0);
            const stop = new AbortController();
            request.signal.addEventListener("abort", () => stop.abort());
            const encoder = new TextEncoder();
            return new Response(new ReadableStream({
                async start(stream) {
                    const send = (message: object) => { try { stream.enqueue(encoder.encode(`${JSON.stringify(message)}\n`)); } catch { /* the page is gone */ } };
                    try {
                        const session = sessions.has(body.session) ? body.session as string : undefined;
                        const answer = await askClaude(overview, question, { ...options, session, signal: stop.signal, onProgress: (progress) => send({ progress }) });
                        if (answer.session) sessions.add(answer.session);
                        send({ answer });
                    } catch (error) {
                        send({ error: (error as Error).message });
                    }
                    try { stream.close(); } catch { /* already closed */ }
                },
                cancel() { stop.abort(); },
            }), { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
        },
    });
    return { url: `http://127.0.0.1:${server.port}/${secret}/`, stop: () => server.stop(true) };
}
