/**
 * Fixtures and helpers shared by the vena-trace tests: hand-built graphs,
 * and small functions that run a trace and return something short to assert on.
 */
import { expect } from 'bun:test';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { analyse } from '../../scripts/analyse';
import { type Graph, type GraphNode, indexGraph, resolveTarget, traverse } from '../../scripts/query';
import { formatPretty } from '../../scripts/query/pretty';

/**
 * A hand-built graph, not one produced by `analyse`. The traversal is a pure
 * consumer of the serialized shape, so testing it against a literal keeps these
 * tests about traversal rather than about whatever the engine happens to emit.
 *
 *   /p/a.ts:  x@1 -> y@2 -> shared@3
 *   /p/b.ts:  shared@3 (same name, different file — the collision case)
 *
 * The function node lives in a separate graph below, so that a direct-flow test
 * asserting on an exact node sequence is not silently also testing the
 * interprocedural hop.
 */
export const NODES: GraphNode[] = [
    { id: "/p/a.ts:0", name: "x", kind: "variable", file: "/p/a.ts", line: 1, start: 0 } as GraphNode,
    { id: "/p/a.ts:10", name: "y", kind: "variable", file: "/p/a.ts", line: 2, start: 10 } as GraphNode,
    { id: "/p/a.ts:20", name: "shared", kind: "variable", file: "/p/a.ts", line: 3, start: 20 } as GraphNode,
    { id: "/p/b.ts:0", name: "shared", kind: "variable", file: "/p/b.ts", line: 3, start: 0 } as GraphNode,
];

export const occ = (code: string) => [{ file: "/p/a.ts", line: 1, code }];

export const GRAPH: Graph = {
    root: "/p",
    nodes: NODES,
    edges: [
        { source: "/p/a.ts:0", target: "/p/a.ts:10", occurrences: occ("const y = x") },
        { source: "/p/a.ts:10", target: "/p/a.ts:20", occurrences: occ("const shared = y") },
    ],
};

/** `GRAPH` with the `y -> shared` hop marked inferred (gap 18). */
export const GRAPH_INF: Graph = {
    ...GRAPH,
    edges: [
        { source: "/p/a.ts:0", target: "/p/a.ts:10", occurrences: occ("const y = x") },
        { source: "/p/a.ts:10", target: "/p/a.ts:20", occurrences: occ("shared = y.slice(1)"), inferred: true },
    ],
};

/** `GRAPH` plus `f@10`, a function returning `y@2`. */
export const GRAPH_FN: Graph = {
    ...GRAPH,
    nodes: [
        ...NODES,
        {
            id: "/p/a.ts:99", name: "f", kind: "function", file: "/p/a.ts", line: 10, start: 99,
            returns: [{ name: "y", file: "/p/a.ts", start: 10 }],
        } as GraphNode,
    ],
};

export const names = (graph: Graph, steps: { node: GraphNode }[]) => steps.map((s) => s.node.name);

export async function fixtureDir(files: Record<string, string>): Promise<string> {
    const dir = `${tmpdir()}/vena-query-${crypto.randomUUID()}`;
    for (const [name, body] of Object.entries(files)) {
        await Bun.write(`${dir}/${name}`, body);
    }
    return dir;
}

/** Every node a trace reaches, as `name@line`, sorted and de-duplicated. */
export async function reach(
    source: string,
    address: string,
    direction: "forward" | "backward",
    strict = false,
): Promise<string[]> {
    const dir = await fixtureDir({ "m.ts": source });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const [start] = resolveTarget(graph as Graph, address);
    expect(start).toBeDefined();
    const result = traverse(graph as Graph, indexGraph(graph as Graph), start!, { direction, strict, maxDepth: 30, maxNodes: 1000 });
    return [...new Set(result.steps.map((s) => `${s.node.name}@${s.node.line}`))].sort();
}

export const TWO_CALLERS = [
    "function id(v) { return v }",   // 1
    "const a = 1;",                   // 2
    "const b = 2;",                   // 3
    "const fromA = id(a);",           // 4
    "const fromB = id(b);",           // 5
].join("\n");

// Two nested calls share the `inner -> p` edge, one occurrence per pair. Each
// inner result must stay paired with its own outer call: `a` reaches only `x`,
// and `x` comes back only from `a`.
export const TWO_NESTED = [
    "function inner(q) { return q }",     // 1
    "function outer(p) { return p }",     // 2
    "const a = 1;",                       // 3
    "const b = 2;",                       // 4
    "const x = outer(inner(a));",         // 5
    "const y = outer(inner(b));",         // 6
].join("\n");

// Gap 20 with `new` wired: the call site and the class now connect, and an
// argument the object never hands back is no longer blamed for what it does.
export const POINT = [
    "class Point {",                                        // 1
    "  constructor(px, py) { this.x = px; this.y = py }",   // 2
    "  getX() { return this.x }",                           // 3
    "}",                                                    // 4
    "const a = 1;",                                         // 5
    "const b = 2;",                                         // 6
    "const p = new Point(a, b);",                           // 7
    "const out = p.getX();",                                // 8
].join("\n");

// Outline's OIDC router: four URLs go into one `endpoints` object, and the code
// reads them back out one property at a time. A value stored under one
// property must not continue through a read of another.
export async function oidcGraph(): Promise<Graph> {
    const dir = `${tmpdir()}/vena-props-${crypto.randomUUID()}`;
    await Bun.write(`${dir}/a.ts`, [
        "function make(endpoints) {",                   // 1
        "  const p = endpoints.pkce",                   // 2
        "  const u = endpoints.userInfoURL",            // 3
        "  const all = endpoints",                      // 4
        "  return [p, u, all]",                         // 5
        "}",                                            // 6
        "const auth = 'a'",                             // 7
        "const info = 'i'",                             // 8
        "make({ authorizationURL: auth, userInfoURL: info, pkce: true })", // 9
    ].join("\n"));
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    return graph;
}

export const reached = (graph: Graph, from: string, direction: "forward" | "backward" = "forward") =>
    traverse(graph, indexGraph(graph), resolveTarget(graph, from)[0]!, { direction }).steps.map((s) => `${s.node.name}@${s.node.line}`);

// Agents point at the line where something happens — `id: share.id,` inside a
// call — not at the line declaring the value. Such a line has no node of its
// own, so `file:line` found nothing. resolveLine answers it from the edges
// that pass through the line, or failing that the values the line reads.
export async function graphOf(files: Record<string, string>): Promise<{ graph: Graph; done: () => Promise<void> }> {
    const dir = `${tmpdir()}/vena-line-${crypto.randomUUID()}`;
    for (const [name, text] of Object.entries(files)) await Bun.write(`${dir}/${name}`, text);
    const { graph } = await analyse(dir);
    return { graph, done: () => rm(dir, { recursive: true, force: true }) };
}

export const RESOLVE = `
const EXTS = [".ts", ".js"];
export function resolve(base: string, files: Set<string>) {
    if (files.has(base)) return base;
    for (const ext of EXTS) {
        const candidate = base + ext;
        if (files.has(candidate)) return candidate;
    }
}
export function load(spec: string, files: Set<string>) {
    const found = resolve(spec, files);
    return found;
}
`;

export async function prettyOf(address: string, direction: "forward" | "backward" = "forward"): Promise<string> {
    const dir = await fixtureDir({ "m.ts": RESOLVE, "m.test.ts": `import { resolve } from "./m"; const hit = resolve("/a", new Set());` });
    const { graph } = await analyse(dir);
    const [start] = resolveTarget(graph as Graph, address);
    const index = indexGraph(graph as Graph);
    const result = traverse(graph as Graph, index, start!, { direction });
    // Before the files go: the layout reads definitions from the source.
    const out = formatPretty(graph as Graph, index, result, { direction }).join("\n");
    await rm(dir, { recursive: true, force: true });
    return out;
}
