/**
 * Traversal: forward and backward, depth and size limits, inferred hops,
 * shapes, and values stored under one property of an object.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { analyse } from '../../scripts/analyse';
import { formatTrace, type Graph, indexGraph, resolveTarget, traverse } from '../../scripts/query';
import { GRAPH, GRAPH_FN, GRAPH_INF, graphOf, names, occ, oidcGraph, reach, reached } from './helpers';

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

// A function that hands back `{ a: x, b: … }`: its result holds x only under
// `.a`. Reading `.b` of it, by `f(x).b`, by destructuring or through a
// variable, used to reach x too.
const MAKES = [
    "function mk(x: number) { return { a: x, b: 2 } }",   // 1
    "const secret = 1",                                    // 2
    "const viaA = mk(secret).a",                           // 3
    "const viaB = mk(secret).b",                           // 4
    "const { a: pickA } = mk(secret)",                     // 5
    "const { b: pickB } = mk(secret)",                     // 6
    "const whole = mk(secret)",                            // 7
    "const wholeA = whole.a",                              // 8
    "const wholeB = whole.b",                              // 9
].join("\n");

test("traverse: a value returned under one property comes out only through that property", async () => {
    const from = await reach(MAKES, "m.ts:2:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["viaA@3", "pickA@5", "whole@7", "wholeA@8"]));
    for (const wrong of ["viaB@4", "pickB@6", "wholeB@9"]) expect(from).not.toContain(wrong);
});

test("traverse: backward, a property of a result comes only from what was returned under it", async () => {
    expect(await reach(MAKES, "m.ts:3:viaA", "backward")).toContain("secret@2");
    expect(await reach(MAKES, "m.ts:6:pickB", "backward")).not.toContain("secret@2");
    expect(await reach(MAKES, "m.ts:9:wholeB", "backward")).not.toContain("secret@2");
    expect(await reach(MAKES, "m.ts:7:whole", "backward")).toContain("secret@2");
});

test("traverse: returned under different properties by different returns, it can come out through either", async () => {
    const source = [
        "function mk(x: number, f: boolean) { if (f) return { a: x }; return { b: x } }",
        "const secret = 1",
        "const out = mk(secret, true).b",
    ].join("\n");
    expect(await reach(source, "m.ts:2:secret", "forward")).toContain("out@3");
});

// `return o.a` hands back `.a` of o, not o: what was stored under `.a` comes
// out, what was stored under `.b` stays in o. The cache in `resolveSite`
// (`site.resolved ??= …; return site.resolved`) is this shape.
const PICKS = [
    "function make(n: number) { return { cb: n } }",                  // 1
    "function pick(o: { a?: any; b?: any }, x: number, y: number) {", // 2
    "    o.a ??= make(x)",                                             // 3
    "    o.b = y",                                                     // 4
    "    return o.a",                                                  // 5
    "}",                                                               // 6
    "const got = pick({}, 1, 2)",                                      // 7
    "const { cb } = pick({}, 3, 4)",                                   // 8
].join("\n");

test("traverse: a returned property comes out of the result, and only that property", async () => {
    const fromX = await reach(PICKS, "m.ts:2:x", "forward");
    expect(fromX).toEqual(expect.arrayContaining(["got@7", "cb@8"]));
    expect(await reach(PICKS, "m.ts:2:y", "forward")).not.toContain("got@7");
});

test("traverse: backward, a returned property comes from what was stored under it", async () => {
    const intoGot = await reach(PICKS, "m.ts:7:got", "backward");
    expect(intoGot).toContain("x@2");
    expect(intoGot).not.toContain("y@2");
    expect(await reach(PICKS, "m.ts:8:cb", "backward")).toEqual(expect.arrayContaining(["make@1", "x@2"]));
});

// The same cache with the object's type imported from another file: a type is
// no class, so the write is a plain object's, as it is with a local type.
const IMPORTED_SITE = {
    "state.ts": "export type Site = { name: string; resolved?: { cb: number } };",
    "a.ts": [
        'import { type Site } from "./state";',                  // 1
        "function make(n: number) { return { cb: n } }",          // 2
        "export function resolve(site: Site, x: number) {",       // 3
        "    site.resolved ??= make(x);",                          // 4
        "    return site.resolved;",                               // 5
        "}",                                                       // 6
    ].join("\n"),
    "b.ts": [
        'import { resolve } from "./a";',                          // 1
        "export const { cb } = resolve({ name: 'n' }, 7);",        // 2
    ].join("\n"),
};

test("traverse: a property written on an object whose type is imported is stored in it", async () => {
    const { graph, done } = await graphOf(IMPORTED_SITE);
    expect(reached(graph, "a.ts:3:x", "forward")).toContain("cb@2");
    expect(reached(graph, "b.ts:2:cb", "backward")).toEqual(expect.arrayContaining(["make@2", "x@3"]));
    await done();
});

// Nested objects: a value two properties deep comes out only through those
// two. The trace used to hold one property, so after `.outer` was read it
// followed every field of what was inside.
const NESTED = [
    "function inner(x: number, y: number) { return { a: x, b: y } }",   // 1
    "function outer(x: number, y: number) {",                            // 2
    "    const box: { r?: { a: number; b: number } } = {}",              // 3
    "    box.r = inner(x, y)",                                           // 4
    "    return box.r",                                                  // 5
    "}",                                                                 // 6
    "const { a: gotA, b: gotB } = outer(1, 2)",                          // 7
    "const deep = { top: { mid: inner(3, 4) } }",                        // 8
    "const viaPath = deep.top.mid.a",                                    // 9
    "const otherPath = deep.top.mid.b",                                  // 10
].join("\n");

test("traverse: a value several properties deep comes out only through those properties", async () => {
    const fromX = await reach(NESTED, "m.ts:2:x", "forward");
    expect(fromX).toContain("gotA@7");
    expect(fromX).not.toContain("gotB@7");
    expect(await reach(NESTED, "m.ts:7:gotB", "backward")).toContain("y@2");
    expect(await reach(NESTED, "m.ts:7:gotB", "backward")).not.toContain("x@2");
});

test("traverse: a read of several properties at once peels them all", async () => {
    expect(await reach(NESTED, "m.ts:1:x", "forward")).toEqual(expect.arrayContaining(["viaPath@9"]));
    expect(await reach(NESTED, "m.ts:1:x", "forward")).not.toContain("otherPath@10");
    expect(await reach(NESTED, "m.ts:10:otherPath", "backward")).not.toContain("x@1");
});

// `{ ...(c && { k: v }) }` is `{ k: v }` when c holds: v stays under `.k`,
// and c only decides whether it is there.
const SPREADS = [
    "function f(v: number, w: number, c: boolean) { return { a: w, ...(c && { k: v }) } }", // 1
    "const { k: gotK, a: gotA } = f(1, 2, true)",                                          // 2
].join("\n");

test("traverse: an object spread into another keeps its keys, past a guard", async () => {
    const fromV = await reach(SPREADS, "m.ts:1:v", "forward");
    expect(fromV).toContain("gotK@2");
    expect(fromV).not.toContain("gotA@2");
    expect(await reach(SPREADS, "m.ts:2:gotA", "backward")).not.toContain("v@1");
});

// A computed hop records the property it read: following `.b` of o, the
// trace passes by `o.a * 2`.
test("traverse: something computed from another property of the object is not followed", async () => {
    const source = [
        "const o: { a?: number; b?: number } = {}",  // 1
        "const secret = 1",                           // 2
        "o.b = secret",                               // 3
        "const fromA = (o.a ?? 0) * 2",               // 4
        "const fromB = (o.b ?? 0) * 2",               // 5
    ].join("\n");
    const from = await reach(source, "m.ts:2:secret", "forward");
    expect(from).toContain("fromB@5");
    expect(from).not.toContain("fromA@4");
});

// One value handed back two ways by two returns: as itself under `.ref`, and
// computed from it under `.size`. Each way keeps its own property, and a check
// on it (`h.kind === "x" ? …`) is neither.
const WAYS = [
    "function f(h: { kind: string; n: number }, flag: boolean) {",          // 1
    "    if (flag) return h.kind === 'x' ? { other: 1 } : { ref: h }",      // 2
    "    return { size: h.n + 1, label: 'l' }",                             // 3
    "}",                                                                     // 4
    "const secret = { kind: 'x', n: 2 }",                                    // 5
    "const { ref, size, label, other } = f(secret, true)",                  // 6
].join("\n");

test("traverse: each return hands a value back its own way, under its own property", async () => {
    const from = await reach(WAYS, "m.ts:5:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["ref@6", "size@6"]));
    for (const wrong of ["label@6", "other@6"]) expect(from).not.toContain(wrong);
    expect(await reach(WAYS, "m.ts:6:other", "backward")).not.toContain("secret@5");
});

// A value under `.timeout` of opts, then something computed from opts: what
// comes out is new, so `.timeout` no longer names where the value is. The key
// used to stay, and cut the trace at the next property read (`sig.length`).
const COMPUTED_FROM = [
    "const secret = 1",                         // 1
    "const opts = { timeout: secret }",         // 2
    "const sig = `${opts}`",                    // 3
    "const out = sig.length",                   // 4
].join("\n");

test("traverse: a property key doesn't survive a hop that computes something new", async () => {
    expect(await reach(COMPUTED_FROM, "m.ts:1:secret", "forward")).toContain("out@4");
});

test("traverse: backward, a property asked about doesn't survive a hop that computes something new", async () => {
    expect(await reach(COMPUTED_FROM, "m.ts:4:out", "backward")).toContain("secret@1");
});

test("traverse: destructuring past `||` or `??` takes the property it names", async () => {
    const source = [
        "const secret = 1",                                   // 1
        "const opts = { timeout: secret, other: 2 }",         // 2
        "const { timeout } = opts || {}",                     // 3
        "const { other } = opts ?? {}",                       // 4
    ].join("\n");
    const from = await reach(source, "m.ts:1:secret", "forward");
    expect(from).toContain("timeout@3");
    expect(from).not.toContain("other@4");
});

// An arrow without braces returns its body: `(x) => x`, `(x) => ({ a: x })`.
// It used to return nothing, so the value stopped at the parameter.
test("traverse: an arrow's expression body is what it returns", async () => {
    const source = [
        "const id = (x: number) => x",                      // 1
        "const wrap = (x: number) => ({ a: x, b: 2 })",     // 2
        "const secret = 1",                                 // 3
        "const same = id(secret)",                          // 4
        "const viaA = wrap(secret).a",                      // 5
        "const viaB = wrap(secret).b",                      // 6
    ].join("\n");
    const from = await reach(source, "m.ts:3:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["same@4", "viaA@5"]));
    expect(from).not.toContain("viaB@6");
    expect(await reach(source, "m.ts:4:same", "backward")).toContain("secret@3");
});

// Inside `return function inner() { … }`, what inner reads isn't returned by
// inner: only its own `return` is. A use in a default parameter isn't either.
test("traverse: a nested function's body isn't part of the return around it", async () => {
    const source = [
        "const secret = 1",                                                      // 1
        "function outer() { return function inner() { const used = secret; return 2 } }",  // 2
        "const got = outer()()",                                                 // 3
        "const withDefault = (x = secret) => 3",                                 // 4
        "const fromDefault = withDefault()",                                     // 5
    ].join("\n");
    const from = await reach(source, "m.ts:1:secret", "forward");
    expect(from).toContain("used@2");
    expect(from).not.toContain("inner@2");
    expect(from).not.toContain("got@3");
    expect(from).not.toContain("fromDefault@5");
});

// A field written after the object exists: `o.k = secret`, then `o.k`. It
// used to go nowhere. Reading another property still doesn't reach it.
test("traverse: a property written onto a plain object comes out through that property", async () => {
    const source = [
        "const secret = 1",                       // 1
        "const o: any = {}",                      // 2
        "o.k = secret",                           // 3
        "const viaK = o.k",                       // 4
        "const viaJ = o.j",                       // 5
        "function fill(t: any) { t.k = secret }", // 6
        "const p: any = {}",                      // 7
        "fill(p)",                                // 8
    ].join("\n");
    const from = await reach(source, "m.ts:1:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["o@2", "viaK@4", "t@6"]));
    expect(from).not.toContain("viaJ@5");
    expect(await reach(source, "m.ts:4:viaK", "backward")).toContain("secret@1");
    expect(await reach(source, "m.ts:5:viaJ", "backward")).not.toContain("secret@1");
});

/* ------------------------------------------- calls through an interface */

// A call on a value typed by an interface reaches every class implementing
// it, across files: through `implements`, an interface that extends it, or an
// abstract base class. With one candidate the hop is proven; with several,
// each is inferred, since only one runs.
const ROUTERS = {
    "router.ts": [
        "export interface Router { add(path: string): void; match(path: string): string }",  // 1
        "export interface Smart extends Router { name: string }",                            // 2
    ].join("\n"),
    "a.ts": [
        "import type { Router } from './router'",
        "export class A implements Router { add(path: string) { const inA = path } match(path: string) { return path } }",  // 2
    ].join("\n"),
    "b.ts": [
        "import type { Smart } from './router'",
        "export class B implements Smart { name = 'b'; add(path: string) { const inB = path } match(path: string) { return '' } }",  // 2
    ].join("\n"),
    "base.ts": [
        "export abstract class Store { abstract save(v: string): void; load(k: string) { return k } }",  // 1
        "export class Mem extends Store { save(v: string) { const inMem = v } }",                      // 2
    ].join("\n"),
    "app.ts": [
        "import type { Router } from './router'",              // 1
        "import type { Store } from './base'",                 // 2
        "declare const router: Router",                        // 3
        "declare const store: Store",                          // 4
        "export function go(secret: string) {",                // 5
        "  router.add(secret)",                                // 6
        "  const got = router.match(secret)",                  // 7
        "  store.save(secret)",                                // 8
        "  const loaded = store.load(secret)",                 // 9
        "}",
    ].join("\n"),
};

test("traverse: a call on an interface reaches every implementing class, across files", async () => {
    const { graph, done } = await graphOf(ROUTERS);
    const from = reached(graph, "app.ts:5:secret");
    expect(from).toEqual(expect.arrayContaining(["inA@2", "inB@2", "got@7", "inMem@2", "loaded@9"]));
    const steps = traverse(graph, indexGraph(graph), resolveTarget(graph, "app.ts:5:secret")[0]!, { maxDepth: 20 }).steps;
    const hop = (name: string, file: string) => steps.find((s) => s.node.name === name && s.node.file.endsWith(file) && !s.revisited);
    // Two routers implement Router: inferred. One class has save: proven.
    expect(hop("path", "a.ts")?.inferred).toBe(true);
    expect(hop("v", "base.ts")?.inferred).toBe(false);
    await done();
});

test("traverse: with no class implementing the interface, the one method of that name still answers", async () => {
    const source = [
        "interface Store { save(x: string): void }",
        "class Mem { save(x: string) { const kept = x } }",   // 2 — no `implements`
        "const secret = 'a'",                                   // 3
        "const st: Store = new Mem() as any",
        "st.save(secret)",
    ].join("\n");
    expect(await reach(source, "m.ts:3:secret", "forward")).toContain("kept@2");
});

test("formatTrace: hops name the property", async () => {
    const graph = await oidcGraph();
    const lines = formatTrace(graph, traverse(graph, indexGraph(graph), resolveTarget(graph, "a.ts:8")[0]!));
    expect(lines.some((l) => l.includes("[contained .userInfoURL]"))).toBe(true);
    expect(lines.some((l) => l.includes("[part .userInfoURL]"))).toBe(true);
});
