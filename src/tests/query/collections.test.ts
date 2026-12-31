/**
 * Collections and promises: a value put into an array, Set or Map comes back
 * out of it as an element (`[]`); an array literal keeps each element at its
 * position; `.length` and checks carry none of it; `p.then(cb)` hands p's
 * value to cb, and cb's result is the call's.
 */
import { expect, test } from 'bun:test';
import { graphOf, reach } from './helpers';
import { indexGraph, type Graph } from '../../scripts/query/graph';
import { resolveTarget } from '../../scripts/query/address';
import { traverse } from '../../scripts/query/traverse';

const lines = (...l: string[]) => l.join("\n");

test("collections: pushed, added and set values come back out as elements", async () => {
    const src = lines(
        "declare function src(): string",                                                         // 1
        "export function run() {",                                                                // 2
        "  const secret = src()",                                                                 // 3
        "  const xs: string[] = []; xs.push(secret); const a = xs[0]; for (const b of xs) {}",   // 4
        "  const s = new Set<string>(); s.add(secret); const c = [...s]",                         // 5
        "  const m = new Map<string, string>(); m.set('k', secret); const d = m.get('k')",        // 6
        "}",
    );
    expect(await reach(src, "m.ts:3:secret", "forward")).toEqual(expect.arrayContaining(["a@4", "b@4", "c@5", "d@6"]));
});

test("collections: a Map's key is how to find the value, not a value in it", async () => {
    const src = lines(
        "declare function src(): string",
        "export function run() { const key = src(); const m = new Map<string, number>(); m.set(key, 1); const out = m.get('x') }",
    );
    expect(await reach(src, "m.ts:2:key", "forward")).not.toContain("out@2");
});

test("collections: .length and checks carry none of the value", async () => {
    const src = lines(
        "declare function src(): string[]",
        "export function run() { const secret = src(); const n = secret.length; const has = secret.includes('a'); const at = secret.indexOf('a') }",
    );
    const from = await reach(src, "m.ts:2:secret", "forward");
    for (const name of ["n@2", "has@2", "at@2"]) expect(from).not.toContain(name);
});

test("collections: an array literal keeps each element at its position", async () => {
    const src = lines(
        "declare function src(): string",
        "export function run() { const secret = src(); const arr = [secret, 'safe']; const first = arr[0]; const second = arr[1]; const [x, y] = arr }",
    );
    const from = await reach(src, "m.ts:2:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["first@2", "x@2"]));
    for (const name of ["second@2", "y@2"]) expect(from).not.toContain(name);
});

test("collections: a callback pushed into a list is called through it", async () => {
    const src = lines(
        "declare function src(): string",
        "export function run() {",
        "  const secret = src()",
        "  const subs: ((x: string) => void)[] = []; subs.push((x) => { const out = x }); subs.forEach((s) => s(secret))",
        "}",
    );
    expect(await reach(src, "m.ts:3:secret", "forward")).toContain("out@4");
});

test("collections: each argument to a rest parameter is one of its elements", async () => {
    const src = lines(
        "declare function src(): string",                                                  // 1
        "function chain(...fns: ((v: string) => void)[]) { return (v: string) => fns.forEach((f) => f(v)) }", // 2
        "export function run() { const secret = src(); chain((a) => { const out = a })(secret) }",          // 3
    );
    // `chain(...)(secret)` is a call on a call's result, which isn't followed;
    // what matters here is that f finds the callback through the rest parameter.
    const back = await reach(src, "m.ts:3:out", "backward");
    expect(back).toContain("a@3");
    const direct = lines(
        "declare function src(): string",
        "function each(v: string, ...fns: ((v: string) => void)[]) { fns.forEach((f) => f(v)) }",
        "export function run() { const secret = src(); each(secret, (a) => { const out = a }) }",
    );
    expect(await reach(direct, "m.ts:3:secret", "forward")).toContain("out@3");
});

test("promises: then hands the value to its callback, and gives back the callback's result", async () => {
    const src = lines(
        "declare function src(): Promise<string>",                                                    // 1
        "export async function run() {",                                                              // 2
        "  const secret = src()",                                                                     // 3
        "  secret.then((v) => { const seen = v })",                                                   // 4
        "  const out = await secret.then((v) => v + '!')",                                            // 5
        "  const none = await secret.then(() => 1)",                                                  // 6
        "  const kept = await secret.catch(() => 'fallback')",                                        // 7
        "  Promise.resolve(src()).then((w) => { const also = w })",                                   // 8
        "}",
    );
    const from = await reach(src, "m.ts:3:secret", "forward");
    expect(from).toEqual(expect.arrayContaining(["seen@4", "out@5", "kept@7"]));
    // `.then(() => 1)` gives back 1, not secret.
    expect(from).not.toContain("none@6");
});

test("collections: an object pushed into a list keeps each value under its key", async () => {
    const src = lines(
        "export function f(data: string) {",                                               // 1
        "  const xs: { body: string; other: string }[] = []",                             // 2
        "  xs.push({ body: data, other: 'x' })",                                          // 3
        "  const yes = xs[0].body; const no = xs[0].other",                               // 4
        "  for (const item of xs) { const alsoYes = item.body; const alsoNo = item.other }", // 5
        "}",
    );
    const from = await reach(src, "m.ts:1:data", "forward");
    expect(from).toEqual(expect.arrayContaining(["yes@4", "alsoYes@5"]));
    for (const name of ["no@4", "alsoNo@5"]) expect(from).not.toContain(name);
});

test("collections: a push into an object imported from another file is stored", async () => {
    const { graph, done } = await graphOf({
        "state.ts": "export const state = { calls: [] as { v: string }[] }",
        "use.ts": [
            "import { state } from './state'",
            "export function put(data: string) { state.calls.push({ v: data }) }",
            "export function get() { for (const c of state.calls) { const b = c.v } }",
        ].join("\n"),
    });
    try {
        const [start] = resolveTarget(graph as Graph, "use.ts:2:data");
        const r = traverse(graph as Graph, indexGraph(graph as Graph), start!, { direction: "forward", maxDepth: 30, maxNodes: 1000 });
        expect(r.steps.map((s) => `${s.node.name}@${s.node.line}`)).toContain("b@3");
    } finally {
        await done();
    }
});

test("objects: putting one property of an object into a literal carries only that property", async () => {
    const src = lines(
        "export function f(secret: string) {",                // 1
        "  const st = { a: secret, b: 'safe' }",              // 2
        "  const o1 = { file: st.b }; const o2 = [st.b]",     // 3
        "  const o3 = { file: st.a }",                        // 4
        "}",
    );
    const from = await reach(src, "m.ts:1:secret", "forward");
    expect(from).toContain("o3@4");
    for (const name of ["o1@3", "o2@3"]) expect(from).not.toContain(name);
});

test("collections: a loop over a copy or reversal of a list still takes one element of it", async () => {
    const src = lines(
        "declare function src(): string",                                                             // 1
        "let subs: { callback: (e: string) => void }[] = [];",                                        // 2
        "export function add() { subs.push({ callback: (e) => { const got = e } }) }",                 // 3
        "export function fire() {",                                                                   // 4
        "  const secret = src();",                                                                    // 5
        "  for (const s of [...subs].reverse()) s.callback(secret);",                                 // 6
        "  for (const t of subs.slice()) { const one = t }",                                          // 7
        "}",
    );
    expect(await reach(src, "m.ts:5:secret", "forward", true)).toContain("got@3");
    // An element, not the list: `.callback` of t is what was pushed, not more.
    expect(await reach(src, "m.ts:7:one", "backward")).toContain("subs@2");
});
