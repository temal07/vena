/**
 * Calls made through a value: `h.fn(x)`, `f(v)` with `f` a parameter,
 * `this.handler(v)`, `handlers["a"](x)`, a function returned by another. Each
 * reaches the functions that value can be, found once the graph is built.
 */
import { expect, test } from 'bun:test';
import { type Graph, indexGraph, resolveTarget, traverse } from '../../scripts/query';
import { graphOf, reach } from './helpers';

const lines = (...l: string[]) => l.join("\n");

test("function values: a function stored in an object, called through it", async () => {
    const src = lines(
        "declare function src(): string",                                      // 1
        "const h = { fn: (x: string) => { const out = x } }",                  // 2
        "export function run() { const secret = src(); h.fn(secret) }",        // 3
    );
    expect(await reach(src, "m.ts:3:secret", "forward")).toContain("out@2");
    expect(await reach(src, "m.ts:2:out", "backward")).toContain("secret@3");
});

test("function values: a callback passed in, stored in a field, or returned", async () => {
    const field = lines(
        "declare function src(): string",
        "class S { handler: (x: string) => void; constructor(h: (x: string) => void) { this.handler = h } go(v: string) { this.handler(v) } }",
        "export function run() { const secret = src(); const s = new S((x) => { const out = x }); s.go(secret) }",
    );
    expect(await reach(field, "m.ts:3:secret", "forward")).toContain("out@3");
    const param = lines(
        "declare function src(): string",
        "function apply(f: (x: string) => void, v: string) { f(v) }",
        "export function run() { const secret = src(); apply((x) => { const out = x }, secret) }",
    );
    expect(await reach(param, "m.ts:3:secret", "forward")).toContain("out@3");
    const made = lines(
        "declare function src(): string",
        "function make() { return (x: string) => { const out = x } }",
        "export function run() { const secret = src(); const f = make(); f(secret) }",
    );
    expect(await reach(made, "m.ts:3:secret", "forward")).toContain("out@2");
});

test("function values: a key picks one function; an unknown key, any of them, inferred", async () => {
    const src = lines(
        "declare function src(): string",                                                                       // 1
        "declare const k: string",                                                                              // 2
        "const handlers: Record<string, (x: string) => void> = { a: (x) => { const outA = x }, b: (y) => { const outB = y } }", // 3
        "export function one() { const secret = src(); handlers['a'](secret) }",                                // 4
        "export function any() { const other = src(); handlers[k](other) }",                                    // 5
    );
    const one = await reach(src, "m.ts:4:secret", "forward");
    expect(one).toContain("outA@3");
    expect(one).not.toContain("outB@3");
    const anyKey = await reach(src, "m.ts:5:other", "forward");
    expect(anyKey).toEqual(expect.arrayContaining(["outA@3", "outB@3"]));
    // Two functions: each is a guess, so a strict trace keeps neither.
    expect(await reach(src, "m.ts:5:other", "forward", true)).not.toContain("outA@3");
});

test("function values: only the property called, not its neighbours", async () => {
    const src = lines(
        "declare function src(): string",
        "const h = { fn: (x: string) => { const outFn = x }, gn: (z: string) => { const outGn = z } }",
        "export function run() { const secret = src(); h.gn(secret) }",
    );
    const from = await reach(src, "m.ts:3:secret", "forward");
    expect(from).toContain("outGn@2");
    expect(from).not.toContain("outFn@2");
});

test("function values: the result comes back from the function, and the guess goes", async () => {
    const src = lines(
        "declare function src(): string",                                          // 1
        "const h = { fn: (x: string) => x + '!', none: (x: string) => 1 }",         // 2
        "export function run() { const secret = src(); const out = h.fn(secret); const n = h.none(secret) }", // 3
    );
    const from = await reach(src, "m.ts:3:secret", "forward");
    expect(from).toContain("out@3");
    // `none` never hands x back: the pass-through guess is dropped once it is found.
    expect(from).not.toContain("n@3");
    // A call through a value nothing is known about still passes through.
    const unknown = lines(
        "declare function src(): string",
        "declare const ext: { go(x: string): string }",
        "export function run() { const secret = src(); const out = ext.go(secret) }",
    );
    expect(await reach(unknown, "m.ts:3:secret", "forward")).toContain("out@3");
});

test("function values: an object of functions imported from another file", async () => {
    const { graph, done } = await graphOf({
        "handlers.ts": "export const handlers = { save: (x: string) => { const outSave = x } }\n",
        "a.ts": lines(
            'import { handlers } from "./handlers"',
            "declare function src(): string",
            "export function run() { const secret = src(); handlers.save(secret) }",
        ),
    });
    const [start] = resolveTarget(graph as Graph, "a.ts:3:secret");
    const steps = traverse(graph as Graph, indexGraph(graph as Graph), start!, { strict: true }).steps;
    await done();
    expect(steps.map((s) => s.node.name)).toContain("outSave");
    // The slots that waited for the functions are gone from the graph.
    expect((graph as Graph).nodes.some((n) => n.kind === "slot")).toBe(false);
});

test("a `this` parameter is a type, not a parameter: the first argument skips it", async () => {
    const src = lines(
        "declare function src(): string",
        "function f(this: unknown, x: string) { const out = x }",
        "export function run() { const secret = src(); f(secret) }",
    );
    expect(await reach(src, "m.ts:3:secret", "forward")).toContain("out@2");
});

test("function values: a callback stored in an imported object, called through it in another file", async () => {
    const { graph, done } = await graphOf({
        "state.ts": "export const state: { onEvent: ((e: string) => void) | null } = { onEvent: null }\n",
        "hook.ts": lines(
            'import { state } from "./state"',
            "export function setHook(hook: (e: string) => void) { state.onEvent = hook }",
            "export function emit(detail: string) { state.onEvent?.(detail) }",
        ),
        "a.ts": lines(
            'import { setHook, emit } from "./hook"',
            "declare function src(): string",
            "setHook((e) => { const out = e })",
            "export function run() { const secret = src(); emit(secret) }",
        ),
    });
    const [start] = resolveTarget(graph as Graph, "a.ts:4:secret");
    const steps = traverse(graph as Graph, indexGraph(graph as Graph), start!).steps;
    await done();
    expect(steps.map((s) => `${s.node.name}@${s.node.line}`)).toContain("out@3");
});

// What a call through a value gives back depends on which function the value
// held. `f(x)` with `f` a parameter linked f to the result; `this.getPath(req)`
// linked nothing, so a trace back from Hono's `path` reached getPath's
// functions but never the option they were chosen from.
test("callee provenance: the result of a call through a field comes from the field too", async () => {
    const src = lines(
        "function getPath(r: string) { return r }",                                                // 1
        "type Opts = { getPath?: (r: string) => string }",                                         // 2
        "class App {",                                                                             // 3
        "  getPath: (r: string) => string",                                                        // 4
        "  constructor(options: Opts) { this.getPath = options.getPath ?? getPath }",              // 5
        "  run(req: string) { const path = this.getPath(req); return path }",                      // 6
        "  pass(req: string) { return this.getPath(req) }",                                        // 7
        "}",
        "export function use(app: App) { const p = app.pass('x') }",                               // 9
    );
    const back = await reach(src, "m.ts:6:path", "backward");
    expect(back).toEqual(expect.arrayContaining(["getPath@4", "options@5"]));
    // Handed straight back: the caller's result comes from the field as well.
    expect(await reach(src, "m.ts:9:p", "backward")).toEqual(expect.arrayContaining(["getPath@4", "options@5"]));
    // And forward: the option reaches the result it chose.
    expect(await reach(src, "m.ts:5:options", "forward")).toContain("path@6");
});

test("callee provenance: a field called with no function found still feeds the result", async () => {
    const src = lines(
        "type Opts = { cb: (r: string) => string }",                                               // 1
        "class S { cb: (r: string) => string; constructor(o: Opts) { this.cb = o.cb } go(v: string) { const r = this.cb(v) } }", // 2
    );
    expect(await reach(src, "m.ts:2:r", "backward")).toEqual(expect.arrayContaining(["cb@2", "o@2"]));
});

// Hono's compose() calls `onError(err, c)`: the app's own default handler, or
// any of the dozens of handlers its tests install. Over the cap, the call
// found nothing at all, and the error never reached the default handler.
test("function values: over the cap, a call outside the tests still reaches the app's own functions", async () => {
    const handlers = Array.from({ length: 21 }, (_, i) => `run((e) => { const seen${i} = e })`).join("\n");
    const { graph, done } = await graphOf({
        "app.ts": lines(
            "declare function src(): Error",                                                   // 1
            "const fallback = (err: Error) => { const shown = err }",                          // 2
            "export function run(onError: (e: Error) => void = fallback) { const err = src(); onError(err) }", // 3
            "run(fallback)",                                                                   // 4
        ),
        "app.test.ts": `import { run } from "./app"\n${handlers}`,
    });
    const [start] = resolveTarget(graph as Graph, "app.ts:3:err");
    const found = traverse(graph as Graph, indexGraph(graph as Graph), start!, { maxDepth: 10, maxNodes: 1000 }).steps.map((s) => `${s.node.name}@${s.node.line}`);
    expect(found).toContain("shown@2");
    // A guess: the tests' handlers are left out, so strict traces drop it.
    const strict = traverse(graph as Graph, indexGraph(graph as Graph), start!, { maxDepth: 10, maxNodes: 1000, strict: true }).steps.map((s) => `${s.node.name}@${s.node.line}`);
    expect(strict).not.toContain("shown@2");
    await done();
});
