/**
 * Collections and promises: a value put into an array, Set or Map comes back
 * out of it as an element (`[]`); an array literal keeps each element at its
 * position; `.length` and checks carry none of it; `p.then(cb)` hands p's
 * value to cb, and cb's result is the call's.
 */
import { expect, test } from 'bun:test';
import { reach } from './helpers';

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
