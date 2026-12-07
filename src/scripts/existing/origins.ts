/**
 * Tool 2, step 3: which places in the project read the same data.
 *
 * "The same data" is where a value comes from (its origin) plus the fields
 * taken from it on the way (its path). Two reads are of the same data when
 * both trace back to one origin by the same path:
 *
 *   isAdminEmail:  const envVar = … process.env.ADMIN_EMAILS …; envVar.split(",")
 *   route.ts:      process.env.ADMIN_EMAILS.split(",")
 *     both: origin `process` (global), path `env.ADMIN_EMAILS`
 *
 * Tracing back follows only steps that keep the value: passed along unchanged
 * (`same`) or a field taken (`part`, which extends the path). It stops where
 * something new is computed (`email.trim()` is new data), never steps into a
 * test file, and never takes an inferred step. A project function's result
 * counts as that function's data: two `res = await app.fetch(req)` are both
 * "the result of fetch".
 */
import { type Graph, type GraphIndex, type GraphNode, isTestFile } from "../query";
import type { Use } from "../types";
import { relative } from "path";

/** Where a value comes from: a node, or a function's result, and the fields
 *  taken from it since, dotted (`env.ADMIN_EMAILS`; empty for the whole). */
export type Origin = { root: GraphNode; result: boolean; path: string };

/** One read of some data: the use, the node it reads, the data's full path
 *  including the fields this use reads, and the steps left after those. */
export type Place = {
    node: GraphNode;
    use: Use;
    origin: Origin;
    /** Origin path plus this use's own leading field reads. */
    path: string;
    /** The use's chain after those field reads: what it does to the data. */
    steps: string[];
};

/** Most origins kept per node: a parameter of a helper called from
 *  everywhere has as many origins as callers, and none of them is the one. */
const MAX_ORIGINS = 8;
/** Longest walk back. */
const MAX_DEPTH = 12;

const join = (a: string, b: string) => (a && b ? `${a}.${b}` : a || b);
const keyOf = (o: Origin) => `${o.root.id}${o.result ? "#result" : ""}`;

export type DataIndex = {
    /** Origins of one node, computed once. */
    origins(node: GraphNode): Origin[];
    /** Every non-test read of `origin`'s data or a field of it. */
    places(origin: Origin): Place[];
    /**
     * The class field or getter the graph resolved `x.name` to, for a read of
     * `x` at `use`: `c.req` in a Hono handler is `Context.req`. Found as the
     * member's own use just after `x` on the same line. Undefined when the
     * graph didn't resolve it.
     */
    memberAfter(use: Use, receiver: string, name: string): GraphNode | undefined;
};

/**
 * Index every read in the project by its origin. Built once per graph; the
 * MCP keeps it beside the graph and rebuilds both together.
 */
export function buildDataIndex(graph: Graph, index: GraphIndex): DataIndex {
    const inTests = (file: string) => isTestFile(relative(graph.root, file));
    const cache = new Map<string, Origin[]>();

    function origins(node: GraphNode): Origin[] {
        const hit = cache.get(node.id);
        if (hit) return hit;
        const found = new Map<string, Origin>();
        const seen = new Set<string>();
        const walk = (current: GraphNode, path: string, depth: number) => {
            if (found.size >= MAX_ORIGINS || seen.has(`${current.id}|${path}`)) return;
            seen.add(`${current.id}|${path}`);
            let moved = false;
            if (depth < MAX_DEPTH) {
                for (const edge of index.incoming.get(current.id) ?? []) {
                    if (edge.inferred) continue;
                    const source = index.byId.get(edge.source);
                    if (!source || (source.kind !== "global" && inTests(source.file))) continue;
                    for (const occurrence of edge.occurrences) {
                        const shape = occurrence.shape ?? "same";
                        if (shape === "result" && source.kind === "function") {
                            moved = true;
                            add({ root: source, result: true, path });
                        } else if (shape === "same" || shape === "part") {
                            moved = true;
                            const taken = shape === "part" ? (occurrence.fromPath ?? occurrence.from ?? "") : "";
                            walk(source, join(taken, path), depth + 1);
                        }
                    }
                }
            }
            if (!moved) add({ root: current, result: false, path });
        };
        const add = (origin: Origin) => {
            const key = `${keyOf(origin)}|${origin.path}`;
            if (!found.has(key) && found.size < MAX_ORIGINS) found.set(key, origin);
        };
        walk(node, "", 0);
        const out = [...found.values()];
        cache.set(node.id, out);
        return out;
    }

    // Every non-test read that does something, filed under its origins.
    const byOrigin = new Map<string, Place[]>();
    for (const node of graph.nodes) {
        if (node.kind !== "global" && inTests(node.file)) continue;
        const reads = node.uses.filter((use) => use.how && !inTests(use.file));
        if (reads.length === 0) continue;
        for (const origin of origins(node)) {
            const list = byOrigin.get(keyOf(origin)) ?? [];
            if (list.length === 0) byOrigin.set(keyOf(origin), list);
            for (const use of reads) {
                const { fields, steps } = splitChain(use.how!.chain ?? []);
                list.push({ node, use, origin, path: join(origin.path, fields.join(".")), steps });
            }
        }
    }

    // Member reads by file and line, built on first use.
    let membersByLine: Map<string, { node: GraphNode; start: number }[]> | undefined;
    const memberAfter = (use: Use, receiver: string, name: string): GraphNode | undefined => {
        if (!membersByLine) {
            membersByLine = new Map();
            for (const node of graph.nodes) {
                if (node.kind !== "field" && node.kind !== "function") continue;
                for (const read of node.uses) {
                    const key = `${read.file}:${read.line}`;
                    const list = membersByLine.get(key) ?? [];
                    if (list.length === 0) membersByLine.set(key, list);
                    list.push({ node, start: read.start });
                }
            }
        }
        // `c.req`, `c?.req`, `c!.req`: the member starts a few characters after `c`.
        const after = use.start + receiver.length;
        return membersByLine.get(`${use.file}:${use.line}`)
            ?.find((m) => m.node.name === name && m.start > after && m.start <= after + 3)?.node;
    };

    return {
        origins,
        memberAfter,
        places(origin) {
            const wanted = origin.path;
            return (byOrigin.get(keyOf(origin)) ?? []).filter((place) =>
                wanted === "" || place.path === wanted || place.path.startsWith(`${wanted}.`));
        },
    };
}

/** `[".env", ".ADMIN_EMAILS", ".split(\",\")"]` → fields `env`, `ADMIN_EMAILS`
 *  and steps `.split(",")`: the leading property reads name the data, the
 *  rest is what is done to it. */
export function splitChain(chain: string[]): { fields: string[]; steps: string[] } {
    let i = 0;
    while (i < chain.length && /^\.[\w$#]+$/.test(chain[i]!)) i++;
    return { fields: chain.slice(0, i).map((step) => step.slice(1)), steps: chain.slice(i) };
}
