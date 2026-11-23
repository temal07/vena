import { test, expect } from 'bun:test';
import { tmpdir } from 'os';
import { rm } from 'fs/promises';
import { analyse } from '../scripts/analyse';
import {
    parseArgs,
    resolveTarget,
    resolveLine,
    nearestNamed,
    indexGraph,
    traverse,
    where,
    formatTrace,
    readableCondition,
    DEFAULT_DEPTH,
    DEFAULT_MAX,
    type Graph,
    type GraphNode,
} from '../scripts/query';
import { formatPretty, isTestFile } from '../scripts/query/pretty';

/* -------------------------------------------------------------- fixtures */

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
const NODES: GraphNode[] = [
    { id: "/p/a.ts:0", name: "x", kind: "variable", file: "/p/a.ts", line: 1, start: 0 } as GraphNode,
    { id: "/p/a.ts:10", name: "y", kind: "variable", file: "/p/a.ts", line: 2, start: 10 } as GraphNode,
    { id: "/p/a.ts:20", name: "shared", kind: "variable", file: "/p/a.ts", line: 3, start: 20 } as GraphNode,
    { id: "/p/b.ts:0", name: "shared", kind: "variable", file: "/p/b.ts", line: 3, start: 0 } as GraphNode,
];

const occ = (code: string) => [{ file: "/p/a.ts", line: 1, code }];

const GRAPH: Graph = {
    root: "/p",
    nodes: NODES,
    edges: [
        { source: "/p/a.ts:0", target: "/p/a.ts:10", occurrences: occ("const y = x") },
        { source: "/p/a.ts:10", target: "/p/a.ts:20", occurrences: occ("const shared = y") },
    ],
};

/** `GRAPH` with the `y -> shared` hop marked inferred (gap 18). */
const GRAPH_INF: Graph = {
    ...GRAPH,
    edges: [
        { source: "/p/a.ts:0", target: "/p/a.ts:10", occurrences: occ("const y = x") },
        { source: "/p/a.ts:10", target: "/p/a.ts:20", occurrences: occ("shared = y.slice(1)"), inferred: true },
    ],
};

/** `GRAPH` plus `f@10`, a function returning `y@2`. */
const GRAPH_FN: Graph = {
    ...GRAPH,
    nodes: [
        ...NODES,
        {
            id: "/p/a.ts:99", name: "f", kind: "function", file: "/p/a.ts", line: 10, start: 99,
            returns: [{ name: "y", file: "/p/a.ts", start: 10 }],
        } as GraphNode,
    ],
};

const names = (graph: Graph, steps: { node: GraphNode }[]) => steps.map((s) => s.node.name);

/* ------------------------------------------------------------- parseArgs */

test("parseArgs: bare target takes the default graph path and direction", () => {
    const args = parseArgs(["res"]);
    expect(args.positionals).toEqual(["res"]);
    expect(args.direction).toBe("forward");
    expect(args.maxDepth).toBe(DEFAULT_DEPTH);
    expect(args.maxNodes).toBe(DEFAULT_MAX);
});

test("parseArgs: a flag does not get eaten as the graph path", () => {
    // The bug this replaced: `--back` landed in argv[3] and became the filename.
    const args = parseArgs(["res", "--back"]);
    expect(args.positionals).toEqual(["res"]);
    expect(args.direction).toBe("backward");
});

test("parseArgs: flags may precede positionals and order is preserved", () => {
    const args = parseArgs(["--back", "--depth", "3", "res", "g.json"]);
    expect(args.positionals).toEqual(["res", "g.json"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(3);
});

test("parseArgs: every flag after the first is honoured", () => {
    // The old parse read argv[4] only, so trailing flags vanished silently.
    const args = parseArgs(["res", "g.json", "--back", "--depth", "3", "--max", "7"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(3);
    expect(args.maxNodes).toBe(7);
});

test("parseArgs: short forms match the long ones", () => {
    const args = parseArgs(["res", "-b", "-d", "2", "-m", "5"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(2);
    expect(args.maxNodes).toBe(5);
});

test("parseArgs: --strict is its own flag and does not imply --back", () => {
    // Both are boolean flags; sharing one branch would make either set both.
    const args = parseArgs(["res", "--strict"]);
    expect(args.strict).toBe(true);
    expect(args.direction).toBe("forward");
});

test("parseArgs: --back does not imply --strict", () => {
    const args = parseArgs(["res", "--back"]);
    expect(args.direction).toBe("backward");
    expect(args.strict).toBe(false);
});

test("parseArgs: --strict and --back compose", () => {
    const args = parseArgs(["res", "-s", "-b"]);
    expect(args.strict).toBe(true);
    expect(args.direction).toBe("backward");
});

test("parseArgs: a value flag with no value is an error, not a silent NaN", () => {
    expect(() => parseArgs(["res", "--depth"])).toThrow("--depth needs a number");
});

test("parseArgs: a value flag does not swallow the next flag", () => {
    expect(() => parseArgs(["res", "--depth", "--back"])).toThrow("positive integer");
});

test("parseArgs: non-numeric and zero values are rejected", () => {
    expect(() => parseArgs(["res", "--depth", "abc"])).toThrow("positive integer");
    expect(() => parseArgs(["res", "--max", "0"])).toThrow("positive integer");
});

test("parseArgs: unknown flags are rejected rather than ignored", () => {
    expect(() => parseArgs(["res", "--bogus"])).toThrow("unknown option --bogus");
});

/* ---------------------------------------------------------- resolveTarget */

test("resolveTarget: a bare name matches every node with that name", () => {
    expect(resolveTarget(GRAPH, "shared")).toHaveLength(2);
});

test("resolveTarget: file:line picks exactly one of two same-named nodes", () => {
    const found = resolveTarget(GRAPH, "b.ts:3");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/b.ts");
});

test("resolveTarget: file:name picks exactly one of two same-named nodes", () => {
    const found = resolveTarget(GRAPH, "a.ts:shared");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/a.ts");
});

test("resolveTarget: a partial filename does not match on a non-segment boundary", () => {
    // `.ts` and `ts` are suffixes of both files but not whole trailing segments.
    expect(resolveTarget(GRAPH, ".ts:3")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "ts:shared")).toHaveLength(0);
});

test("resolveTarget: an absolute path works as well as a relative one", () => {
    expect(resolveTarget(GRAPH, "/p/b.ts:3")).toHaveLength(1);
});

// Agents write the name after the line — `index.ts:33:operation` — which split on
// the last colon looked for a file called `index.ts:33`.
test("resolveTarget: file:line:name picks the node with that name on that line", () => {
    const found = resolveTarget(GRAPH, "a.ts:3:shared");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/a.ts");
    expect(resolveTarget(GRAPH, "a.ts:2:y").map((n) => n.name)).toEqual(["y"]);
});

test("resolveTarget: file:line:name needs both to match", () => {
    expect(resolveTarget(GRAPH, "a.ts:3:x")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "b.ts:3:x")).toHaveLength(0);
});

// A line number off by a few is the usual mistake; the name says what was meant.
test("nearestNamed: the closest same-named declaration in that file", () => {
    expect(nearestNamed(GRAPH, "a.ts:9:y")?.line).toBe(2);
    expect(nearestNamed(GRAPH, "b.ts:1:shared")?.file).toBe("/p/b.ts");
    expect(nearestNamed(GRAPH, "a.ts:2:nope")).toBeUndefined();
    expect(nearestNamed(GRAPH, "a.ts:y")).toBeUndefined();
});

test("resolveTarget: no match returns empty rather than throwing", () => {
    expect(resolveTarget(GRAPH, "nope")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "a.ts:999")).toHaveLength(0);
});

test("where: prints the address resolveTarget accepts, so output round-trips", () => {
    const node = resolveTarget(GRAPH, "b.ts:3")[0]!;
    const printed = where(GRAPH, node);
    expect(printed).toBe("b.ts:3");
    expect(resolveTarget(GRAPH, printed)).toEqual([node]);
});

/* -------------------------------------------------------------- traversal */

test("traverse: forward follows outgoing edges downstream", () => {
    const start = resolveTarget(GRAPH, "a.ts:x")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start);
    expect(names(GRAPH, result.steps)).toEqual(["x", "y", "shared"]);
});

test("traverse: backward follows the same edges upstream", () => {
    const start = resolveTarget(GRAPH, "a.ts:shared")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start, { direction: "backward" });
    expect(names(GRAPH, result.steps)).toEqual(["shared", "y", "x"]);
});

test("traverse: backward from an isolated node returns only itself", () => {
    const start = resolveTarget(GRAPH, "b.ts:shared")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start, { direction: "backward" });
    expect(names(GRAPH, result.steps)).toEqual(["shared"]);
});

test("traverse: forward hops to functions that return the node", () => {
    const start = resolveTarget(GRAPH_FN, "a.ts:y")[0]!;
    const result = traverse(GRAPH_FN, indexGraph(GRAPH_FN), start);
    expect(names(GRAPH_FN, result.steps)).toContain("f");
});

test("traverse: backward from a function steps into what it returns", () => {
    // The mirror of the hop above, and it reads `returns` off the node rather
    // than needing the inverted map forward uses.
    const start = resolveTarget(GRAPH_FN, "a.ts:f")[0]!;
    const result = traverse(GRAPH_FN, indexGraph(GRAPH_FN), start, { direction: "backward" });
    expect(names(GRAPH_FN, result.steps)).toEqual(["f", "y", "x"]);
});

test("traverse: maxDepth bounds the walk and says so", () => {
    const start = resolveTarget(GRAPH, "a.ts:x")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start, { maxDepth: 1 });
    expect(names(GRAPH, result.steps)).toEqual(["x", "y"]);
    expect(result.depthLimited).toBe(true);
});

test("traverse: maxNodes caps lines emitted and sets truncated", () => {
    const start = resolveTarget(GRAPH, "a.ts:x")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start, { maxNodes: 2 });
    expect(result.steps).toHaveLength(2);
    expect(result.truncated).toBe(true);
});

test("traverse: an unbounded walk reports neither limit", () => {
    const start = resolveTarget(GRAPH, "a.ts:x")[0]!;
    const result = traverse(GRAPH, indexGraph(GRAPH), start);
    expect(result.truncated).toBe(false);
    expect(result.depthLimited).toBe(false);
});

test("traverse: inferred edges are followed by default and flagged on the step", () => {
    const start = resolveTarget(GRAPH_INF, "a.ts:x")[0]!;
    const result = traverse(GRAPH_INF, indexGraph(GRAPH_INF), start);
    expect(names(GRAPH_INF, result.steps)).toEqual(["x", "y", "shared"]);
    // The flag describes the hop taken, so it lands on the step it produced.
    expect(result.steps.map((s) => s.inferred === true)).toEqual([false, false, true]);
});

test("traverse: --strict stops at an inferred edge", () => {
    const start = resolveTarget(GRAPH_INF, "a.ts:x")[0]!;
    const result = traverse(GRAPH_INF, indexGraph(GRAPH_INF), start, { strict: true });
    expect(names(GRAPH_INF, result.steps)).toEqual(["x", "y"]);
});

test("traverse: --strict applies backward too", () => {
    const start = resolveTarget(GRAPH_INF, "a.ts:shared")[0]!;
    expect(names(GRAPH_INF, traverse(GRAPH_INF, indexGraph(GRAPH_INF), start, {
        direction: "backward",
    }).steps)).toEqual(["shared", "y", "x"]);
    expect(names(GRAPH_INF, traverse(GRAPH_INF, indexGraph(GRAPH_INF), start, {
        direction: "backward", strict: true,
    }).steps)).toEqual(["shared"]);
});

test("formatTrace: marks inferred hops and leaves proven ones unmarked", () => {
    const start = resolveTarget(GRAPH_INF, "a.ts:x")[0]!;
    const lines = formatTrace(GRAPH_INF, traverse(GRAPH_INF, indexGraph(GRAPH_INF), start));
    expect(lines[1]).not.toContain("~inferred");
    expect(lines[2]).toContain("~inferred");
});

test("traverse: a cycle terminates and is marked as revisited", () => {
    const cyclic: Graph = {
        ...GRAPH,
        edges: [
            { source: "/p/a.ts:0", target: "/p/a.ts:10", occurrences: occ("const y = x") },
            { source: "/p/a.ts:10", target: "/p/a.ts:0", occurrences: occ("x = y") },
        ],
    };
    const start = resolveTarget(cyclic, "a.ts:x")[0]!;
    const result = traverse(cyclic, indexGraph(cyclic), start);
    expect(names(cyclic, result.steps)).toEqual(["x", "y", "x"]);
    expect(result.steps.at(-1)!.revisited).toBe(true);
});

/* ------------------------------------------------------------- end to end */

async function fixtureDir(files: Record<string, string>): Promise<string> {
    const dir = `${tmpdir()}/vena-query-${crypto.randomUUID()}`;
    for (const [name, body] of Object.entries(files)) {
        await Bun.write(`${dir}/${name}`, body);
    }
    return dir;
}

test("end to end: backward trace finds every source that feeds one variable", async () => {
    // The shape that motivated this change — compose.ts's `res`, assigned from
    // three different calls. Forward from `res` finds nothing; the answer is
    // entirely upstream.
    const dir = await fixtureDir({
        "m.ts": `
            export function pick(a, b, c) {
                let res;
                res = a;
                res = b;
                res = c;
                return res;
            }
        `,
    });
    const { graph } = await analyse(dir);
    const start = resolveTarget(graph as Graph, "m.ts:res");

    expect(start).toHaveLength(1);
    const result = traverse(graph as Graph, indexGraph(graph as Graph), start[0]!, { direction: "backward" });
    expect(names(graph as Graph, result.steps).sort()).toEqual(["a", "b", "c", "res"]);

    await rm(dir, { recursive: true, force: true });
});

test("end to end: an address printed by where() resolves on a real graph", async () => {
    const dir = await fixtureDir({ "one.ts": `const a = 1; const b = a;` });
    const { graph } = await analyse(dir);

    const [node] = resolveTarget(graph as Graph, "one.ts:b");
    expect(node).toBeDefined();
    expect(resolveTarget(graph as Graph, where(graph as Graph, node!))).toContain(node!);

    await rm(dir, { recursive: true, force: true });
});

/* ---------------------------------------------------------- call matching */

// A value that enters a function through one call can only leave through that
// call. Without matching, `sha1(data)` traced into `createHash` and back out to
// `sha256`'s result, because both call it — Hono benchmark Q17, a negative
// control that broke once gap 19 gave `createHash` its incoming arguments.

/** Every node a trace reaches, as `name@line`, sorted and de-duplicated. */
async function reach(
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

const TWO_CALLERS = [
    "function id(v) { return v }",   // 1
    "const a = 1;",                   // 2
    "const b = 2;",                   // 3
    "const fromA = id(a);",           // 4
    "const fromB = id(b);",           // 5
].join("\n");

test("call matching: forward returns only to the call the value went in through", async () => {
    expect(await reach(TWO_CALLERS, "m.ts:a", "forward"))
        .toEqual(["a@2", "fromA@4", "id@1", "v@1"]);
});

test("call matching: backward takes only the arguments at the call it came from", async () => {
    expect(await reach(TWO_CALLERS, "m.ts:fromA", "backward"))
        .toEqual(["a@2", "fromA@4", "id@1", "v@1"]);
});

// Starting inside the function there is no call to return to, so every caller
// is a real way out — and every argument a real way in.
test("call matching: forward from inside the function reaches every caller", async () => {
    expect(await reach(TWO_CALLERS, "m.ts:v", "forward"))
        .toEqual(["fromA@4", "fromB@5", "id@1", "v@1"]);
});

test("call matching: backward from a parameter reaches every argument", async () => {
    expect(await reach(TWO_CALLERS, "m.ts:v", "backward"))
        .toEqual(["a@2", "b@3", "v@1"]);
});

// A write inside the body is not an argument. It must be followed without
// leaving the call — dropping it would lose `d`, and treating it as a call
// site would make it the only match and lose `a`.
test("call matching: a write to a parameter inside the body is still followed", async () => {
    const source = [
        "function f(v) {",                // 1
        "  const d = 0;",                 // 2
        "  if (!v) v = d;",               // 3
        "  return v;",                    // 4
        "}",                              // 5
        "const a = 1;",                   // 6
        "const b = 2;",                   // 7
        "const fromA = f(a);",            // 8
        "const fromB = f(b);",            // 9
    ].join("\n");
    expect(await reach(source, "m.ts:fromA", "backward"))
        .toEqual(["a@6", "d@2", "f@1", "fromA@8", "v@1"]);
});

// Two levels: the value has to come back out of `inner` into `outer`'s body,
// and out of `outer` to `x` — not to `y` (another call to outer) or `z`
// (another call to inner).
test("call matching: nested calls each return to their own call site", async () => {
    const source = [
        "function inner(q) { return q }",     // 1
        "function outer(p) { return inner(p) }", // 2
        "const a = 1;",                       // 3
        "const b = 2;",                       // 4
        "const c = 3;",                       // 5
        "const x = outer(a);",                // 6
        "const y = outer(b);",                // 7
        "const z = inner(c);",                // 8
    ].join("\n");
    const reached = await reach(source, "m.ts:a", "forward");
    expect(reached).toContain("x@6");
    expect(reached).not.toContain("y@7");
    expect(reached).not.toContain("z@8");
});

// Calls are matched by the call expression's offset, not by line, so one split
// across lines — the argument and the callee on different lines — still returns
// only to its own caller.
test("call matching: a call split across lines still returns only to its caller", async () => {
    const source = [
        "function id(v) { return v }",   // 1
        "const a = 1;",                   // 2
        "const b = 2;",                   // 3
        "const fromA = id(",              // 4
        "  a);",                          // 5
        "const fromB = id(b);",           // 6
    ].join("\n");
    const reached = await reach(source, "m.ts:a", "forward");
    expect(reached).toContain("fromA@4");
    expect(reached).not.toContain("fromB@6");
});

// The same edge can leave one call and enter another: in `outer(inner(a))`, the
// `inner -> p` edge is inner's result *and* outer's argument.
test("call matching: a result passed straight into another call keeps both calls", async () => {
    const source = [
        "function inner(q) { return q }",     // 1
        "function outer(p) { return p }",     // 2
        "const a = 1;",                       // 3
        "const b = 2;",                       // 4
        "const x = outer(inner(a));",         // 5
        "const y = outer(b);",                // 6
        "const z = inner(b);",                // 7
    ].join("\n");
    const reached = await reach(source, "m.ts:a", "forward");
    expect(reached).toContain("x@5");
    expect(reached).not.toContain("y@6");
    expect(reached).not.toContain("z@7");
});

// Two nested calls share the `inner -> p` edge, one occurrence per pair. Each
// inner result must stay paired with its own outer call: `a` reaches only `x`,
// and `x` comes back only from `a`.
const TWO_NESTED = [
    "function inner(q) { return q }",     // 1
    "function outer(p) { return p }",     // 2
    "const a = 1;",                       // 3
    "const b = 2;",                       // 4
    "const x = outer(inner(a));",         // 5
    "const y = outer(inner(b));",         // 6
].join("\n");

test("call matching: nested calls sharing an edge keep each inner result with its outer call", async () => {
    for (const strict of [false, true]) {
        const forward = await reach(TWO_NESTED, "m.ts:a", "forward", strict);
        expect(forward).toContain("x@5");
        expect(forward).not.toContain("y@6");
        const backward = await reach(TWO_NESTED, "m.ts:x", "backward", strict);
        expect(backward).toContain("a@3");
        expect(backward).not.toContain("b@4");
    }
});

// A function reached by aliasing rather than calling (`const g = id`) is not
// inside any call, so its returns lead back to every argument, as before.
test("call matching: backward through an alias of a function is not call-restricted", async () => {
    const source = TWO_CALLERS + "\nconst g = id;";   // line 6
    expect(await reach(source, "m.ts:g", "backward"))
        .toEqual(["a@2", "b@3", "g@6", "id@1", "v@1"]);
});

// A graph written before call offsets existed has neither field, so nothing is
// ever entered or left and the trace behaves exactly as it did then.
test("call matching: a graph without call offsets traces as it always did", () => {
    const steps = traverse(GRAPH_FN, indexGraph(GRAPH_FN), resolveTarget(GRAPH_FN, "a.ts:x")[0]!).steps;
    expect(names(GRAPH_FN, steps)).toContain("f");
});

// Recursion re-enters the same call every pass. Pushing it each time made every
// pass a new context, so the walk never terminated short of the depth limit.
test("call matching: recursion terminates without a depth limit", async () => {
    const source = [
        "function down(n) { return n ? down(n - 1) : n }",   // 1
        "const start = 5;",                                   // 2
        "const out = down(start);",                           // 3
        "const other = down(9);",                             // 4
    ].join("\n");
    const dir = await fixtureDir({ "m.ts": source });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const [start] = resolveTarget(graph as Graph, "m.ts:start");
    const result = traverse(graph as Graph, indexGraph(graph as Graph), start!, { maxDepth: 100_000, maxNodes: 100_000 });
    const reached = result.steps.map((s) => `${s.node.name}@${s.node.line}`);
    expect(reached).toContain("out@3");
    expect(reached).not.toContain("other@4");
});

test("call matching: leaving a function started inside follows a caller's `return inner()`", async () => {
    const source = [
        "function inner(p) { const q = p; return q }",   // 1
        "function wrap() { return inner(1) }",           // 2
        "const out = wrap();",                           // 3
    ].join("\n");
    expect(await reach(source, "m.ts:q", "forward")).toEqual(["inner@1", "out@3", "q@1", "wrap@2"]);
});

// Gap 20 — Hono benchmark Q9's shape: a constructor argument stored on `this`
// and handed back by another method. The trace used to stop at the parameter.
test("fields: a constructor argument reaches what another method returns", async () => {
    const source = [
        "class HTTPException {",                                           // 1
        "  constructor(code) { this.status = code }",                      // 2
        "  getResponse() { return this.status }",                          // 3
        "}",                                                               // 4
        "const e = new HTTPException(500);",                               // 5
        "const res = e.getResponse();",                                    // 6
    ].join("\n");
    expect(await reach(source, "m.ts:code", "forward"))
        .toEqual(["code@2", "getResponse@3", "res@6", "status@2"]);
});

// Gap 20 with `new` wired: the call site and the class now connect, and an
// argument the object never hands back is no longer blamed for what it does.
const POINT = [
    "class Point {",                                        // 1
    "  constructor(px, py) { this.x = px; this.y = py }",   // 2
    "  getX() { return this.x }",                           // 3
    "}",                                                    // 4
    "const a = 1;",                                         // 5
    "const b = 2;",                                         // 6
    "const p = new Point(a, b);",                           // 7
    "const out = p.getX();",                                // 8
].join("\n");

test("fields: forward from a constructor argument reaches what a method returns", async () => {
    expect(await reach(POINT, "m.ts:a", "forward"))
        .toEqual(["a@5", "getX@3", "out@8", "px@2", "x@2"]);
});

test("fields: backward from a method's result reaches only the argument it returns", async () => {
    const sources = await reach(POINT, "m.ts:out", "backward");
    expect(sources).toContain("a@5");
    expect(sources).not.toContain("b@6");
});

/* --------------------------------------------------------------- shapes */

// A trace says what arrives at each hop, not only where: `-> [part]` for one
// property of the value, `[computed]` for something new made from it.
test("formatTrace: each hop is labelled with what arrives", async () => {
    const dir = `${tmpdir()}/vena-shape-${crypto.randomUUID()}`;
    await Bun.write(`${dir}/a.ts`, [
        "const share = { id: 1, name: 'x' }",   // 1
        "const id = share.id",                  // 2
        "const label = `#${id}`",               // 3
        "const same = share",                   // 4
    ].join("\n"));
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const start = resolveTarget(graph, "a.ts:1")[0]!;
    const lines = formatTrace(graph, traverse(graph, indexGraph(graph), start));
    expect(lines.some((l) => l.includes("-> [part .id] via") && l.includes("id [variable]"))).toBe(true);
    // Step 3: a computed hop shows the expression that computed it.
    expect(lines.some((l) => l.includes("-> [computed: `#${id}`] via") && l.includes("label [variable]"))).toBe(true);
    expect(lines.some((l) => /-> via .* same \[variable\]/.test(l))).toBe(true);
});

/* ------------------------------------------- object properties in traces */

// Outline's OIDC router: four URLs go into one `endpoints` object, and the code
// reads them back out one property at a time. A value stored under one
// property must not continue through a read of another.
async function oidcGraph(): Promise<Graph> {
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

const reached = (graph: Graph, from: string, direction: "forward" | "backward" = "forward") =>
    traverse(graph, indexGraph(graph), resolveTarget(graph, from)[0]!, { direction }).steps.map((s) => `${s.node.name}@${s.node.line}`);

test("traverse: a value stored under one property doesn't come out through another", async () => {
    const graph = await oidcGraph();
    const fromAuth = reached(graph, "a.ts:7");
    expect(fromAuth).toContain("endpoints@1");
    expect(fromAuth).not.toContain("p@2");
    expect(fromAuth).not.toContain("u@3");
    // The whole object passed on still holds it.
    expect(fromAuth).toContain("all@4");
    const fromInfo = reached(graph, "a.ts:8");
    expect(fromInfo).toContain("u@3");
    expect(fromInfo).not.toContain("p@2");
});

test("traverse: backward, a property read comes only from what was stored under it", async () => {
    const graph = await oidcGraph();
    const intoU = reached(graph, "a.ts:3", "backward");
    expect(intoU).toContain("info@8");
    expect(intoU).not.toContain("auth@7");
});

test("formatTrace: hops name the property", async () => {
    const graph = await oidcGraph();
    const lines = formatTrace(graph, traverse(graph, indexGraph(graph), resolveTarget(graph, "a.ts:8")[0]!));
    expect(lines.some((l) => l.includes("[contained .userInfoURL]"))).toBe(true);
    expect(lines.some((l) => l.includes("[part .userInfoURL]"))).toBe(true);
});

/* ------------------------------------------- a line that declares nothing */

// Agents point at the line where something happens — `id: share.id,` inside a
// call — not at the line declaring the value. Such a line has no node of its
// own, so `file:line` found nothing. resolveLine answers it from the edges
// that pass through the line, or failing that the values the line reads.
async function graphOf(files: Record<string, string>): Promise<{ graph: Graph; done: () => Promise<void> }> {
    const dir = `${tmpdir()}/vena-line-${crypto.randomUUID()}`;
    for (const [name, text] of Object.entries(files)) await Bun.write(`${dir}/${name}`, text);
    const { graph } = await analyse(dir);
    return { graph, done: () => rm(dir, { recursive: true, force: true }) };
}

test("resolveLine: a line with flow through it gives that flow's edges", async () => {
    const { graph, done } = await graphOf({
        "a.ts": [
            "function load(id) {",     // 1
            "  return id",             // 2
            "}",                       // 3
            "function f(share) {",     // 4
            "  const r = load(",       // 5
            "    share.id,",           // 6
            "  )",                     // 7
            "  return r",              // 8
            "}",                       // 9
        ].join("\n"),
    });
    expect(resolveTarget(graph, "a.ts:6")).toEqual([]);
    const answer = resolveLine(graph, "a.ts:6")!;
    const names = answer.through.map((e) => {
        const byId = new Map(graph.nodes.map((n) => [n.id, n.name]));
        return `${byId.get(e.source)} -> ${byId.get(e.target)}`;
    });
    expect(names).toEqual(["share -> id"]);
    await done();
});

test("resolveLine: a line with no flow through it gives the values it reads", async () => {
    const { graph, done } = await graphOf({
        "a.ts": [
            "function g(ctx) {",       // 1
            "  const user = 1",        // 2
            "  ctx.auth = {",          // 3
            "    user,",               // 4
            "  }",                     // 5
            "}",                       // 6
        ].join("\n"),
    });
    const answer = resolveLine(graph, "a.ts:4")!;
    expect(answer.through).toEqual([]);
    expect(answer.used.map((n) => `${n.name}@${n.line}`)).toEqual(["user@2"]);
    await done();
});

test("resolveLine: an address that isn't file:line, or a line that reads nothing, gives nothing", async () => {
    const { graph, done } = await graphOf({ "a.ts": "const a = 1\n\nconst b = 2\n" });
    expect(resolveLine(graph, "a")).toBeUndefined();
    expect(resolveLine(graph, "a.ts:2")).toBeUndefined();
    await done();
});

/* ------------------------------------------------ readable layout (pretty) */

const RESOLVE = `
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

async function prettyOf(address: string, direction: "forward" | "backward" = "forward"): Promise<string> {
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

test("pretty: the value's definition, and where each part comes from", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).toContain("= base + ext");
    expect(out).toContain("made from");
    expect(out).toMatch(/ext\s+variable\s+:5/);
    expect(out).toContain("= one of EXTS");
    expect(out).toContain('EXTS :2 = [".ts", ".js"]');
    expect(out).toMatch(/base\s+param of resolve\(\)/);
    expect(out).toContain("passed in as spec");
});

test("pretty: a return shows its own line and the conditions it runs under", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).toContain("returned by resolve()  :7");
    expect(out).toContain("only if not files.has(base) and files.has(candidate)");
    expect(out).toContain("found  :11");
});

test("pretty: hops into test files are counted, not shown", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).not.toContain("hit");
    expect(out).toContain("+1 in tests");
});

test("plain: conditions and the return line are appended to the hop", async () => {
    const dir = await fixtureDir({ "m.ts": RESOLVE });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const [start] = resolveTarget(graph as Graph, "m.ts:candidate");
    const lines = formatTrace(graph as Graph, traverse(graph as Graph, indexGraph(graph as Graph), start!));
    expect(lines.find((l) => l.includes("returned by resolve"))).toContain("— returned at line 7 only if not files.has(base) and files.has(candidate)");
});

test("conditions read the way a person says them", () => {
    expect(readableCondition("not !ready")).toBe("ready");
    expect(readableCondition("not a !== b")).toBe("a === b");
    expect(readableCondition("not (x === 1)")).toBe("x !== 1");
    expect(readableCondition("not a && b")).toBe("not (a && b)");
    expect(readableCondition("files.has(c)")).toBe("files.has(c)");
});

test("test files are recognised by name and folder", () => {
    expect(isTestFile("/p/src/a.test.ts")).toBe(true);
    expect(isTestFile("/p/src/tests/a.ts")).toBe(true);
    expect(isTestFile("/p/src/__tests__/a.tsx")).toBe(true);
    expect(isTestFile("/p/src/contest.ts")).toBe(false);
});

test("parseArgs: --plain, --pretty and --tests", () => {
    expect(parseArgs(["a.ts:1", "--plain"]).pretty).toBe(false);
    expect(parseArgs(["a.ts:1", "--pretty", "--tests"])).toMatchObject({ pretty: true, tests: true });
    expect(parseArgs(["a.ts:1"]).pretty).toBeUndefined();
});
