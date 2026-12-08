/**
 * Tool 2, step 4: matching the agent's planned code against the project.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { findExisting } from '../../scripts/existing/match';
import { buildDataIndex } from '../../scripts/existing/origins';
import { indexGraph, resolveTarget, type Graph } from '../../scripts/query';
import { fixtureDir } from '../engine/helpers';

/** `strong|weak file in fn N/M`, or the error. */
async function existing(files: Record<string, string>, address: string, code: string): Promise<string[]> {
    const dir = await fixtureDir(files);
    const graph = (await analyse(dir)).graph as Graph;
    await rm(dir, { recursive: true, force: true });
    const index = indexGraph(graph);
    const [target] = resolveTarget(graph, address);
    if (!target) throw new Error(`no ${address}`);
    const answer = findExisting(graph, index, buildDataIndex(graph, index), target, code);
    if ("error" in answer) return [`error: ${answer.error}`];
    const show = (kind: string) => (m: (typeof answer.strong)[number]) =>
        `${kind} ${m.file}:${m.lines[0]} in ${m.fn?.name ?? "top"} ${m.matched}/${m.total}`;
    return [...answer.strong.map(show("strong")), ...answer.weak.map(show("weak"))];
}

test("backtest: the same env variable split the same way, in another file", async () => {
    expect(await existing({
        "auth.ts": `export function isAdmin(email) {\nconst raw = process.env.ADMIN_EMAILS;\nconst list = raw?.split(",").map((e) => e.trim()) ?? [];\nreturn list.includes(email);\n}`,
        "other.ts": `export const port = process.env.PORT?.split(",");`,
    }, "global:process", `const admins = process.env.ADMIN_EMAILS?.split(",").map((e) => e.trim()) ?? [];\nreturn admins.includes(email);`)).toEqual([
        // split, map, ?? and then .includes on what it stored: all four.
        "strong auth.ts:3 in isAdmin 4/4",
    ]);
});

test("partial overlaps count and rank below fuller ones", async () => {
    expect(await existing({
        "a.ts": `export function full(row) { return row.isSelected && !row.disabled; }\nexport function half(row) { return row.isSelected; }\nexport function list(rows) { rows.forEach((r) => { full(r); half(r); }); }`,
    }, "a.ts:3:r", `if (row.isSelected && !row.disabled) {}`.replaceAll("row", "r"))).toEqual([
        "strong a.ts:1 in full 2/2",
        // `half` only checks one flag: a lone flag check is not a match on its own.
    ]);
});

test("weak: a small named helper does the same operation, with a specific value, to its own input", async () => {
    expect(await existing({
        "format.ts": `export function formatAmount(cents) { return "$" + (cents / 100).toFixed(2); }`,
        "csv.ts": `export function row(order) { return [order.id]; }`,
    }, "csv.ts:1:order", `(order.totalCents / 100).toFixed(2)`)).toEqual([
        "weak format.ts:1 in formatAmount 1/1",
    ]);
});

test("weak: the agent's step on a field of an item still matches a helper's step on its input", async () => {
    // bob: `list.map((invoice) => (invoice.amountCents / 100).toFixed(2))` next
    // to `formatAmount(cents)` doing `cents / 100`.
    expect(await existing({
        "format.ts": `export function formatAmount(cents) { return "$" + (cents / 100).toFixed(2); }`,
        "list.ts": `export function total(list) { return list.length; }`,
    }, "list.ts:1:list", `list.map((invoice) => (invoice.amountCents / 100).toFixed(2))`)).toEqual([
        "weak format.ts:1 in formatAmount 1/3",
    ]);
});

test("noise: enum branching, loop bounds and calling the data's own helper are not matches", async () => {
    const files = {
        "a.ts": `enum Kind { A, B }\nexport function f(k: Kind, xs) { if (k === Kind.A) {} for (let i = 0; i < xs.length; i++) {} }\nexport function g(k: Kind, xs) { if (k === Kind.A) {} for (let i = 0; i < xs.length; i++) {} }\nexport const helper = (x) => x + 1;\nexport function h() { helper(1); helper(2); }`,
        "b.ts": `import { f, g, helper } from "./a";\nexport function main(k, xs) { f(k, xs); g(k, xs); }`,
    };
    expect(await existing(files, "b.ts:2:k", `if (k === Kind.A) {}\nif (k.size > 3) {}`)).toEqual([]);
    expect(await existing(files, "a.ts:4:helper", `helper(3)`)).toEqual([]);
});

test("code that only stores the data has nothing to compare", async () => {
    expect((await existing({ "a.ts": `export function f(x) { return x.trim(); }` }, "a.ts:1:x", `const y = x;`))[0])
        .toStartWith("error: The code reads the data but does nothing to it");
});

test("A: data named by the name a file imports it as", async () => {
    // `env` in attachments.ts is `default` in env.ts; the code reads it as `env`.
    const files = {
        "env.ts": `class Env { METHOD = "put"; }\nexport default new Env();`,
        "a.ts": `import env from "./env";\nexport function a() { return env.METHOD === "put"; }`,
        "b.ts": `import env from "./env";\nexport function b() { const usePut = env.METHOD === "put"; return usePut; }`,
    };
    const dir = await fixtureDir(files);
    const graph = (await analyse(dir)).graph as Graph;
    await rm(dir, { recursive: true, force: true });
    const { existing } = await import('../../scripts/mcp/existing');
    const index = indexGraph(graph);
    const text = existing(graph, index, buildDataIndex(graph, index), "b.ts:env", `env.METHOD === "put"`).text;
    expect(text).toStartWith("env is imported in that file; using its declaration, env.ts:2:default.");
    expect(text).toContain("a.ts:2  in a()  matches 1 of 1 steps");
});

test("B: reads through a class getter tie together handlers that each get their own object", async () => {
    // Hono hands every middleware its own `c`; only `Context.req` connects them.
    expect(await existing({
        "context.ts": `export class Req { method = "GET"; }\nexport class Context { get req(): Req { return new Req(); } }`,
        "a.ts": `import { Context } from "./context";\nexport function a(c: Context) { if (c.req.method === "GET") {} }`,
        "b.ts": `import { Context } from "./context";\nexport function b(c: Context) { if (c.req.method === "GET") {} }`,
    }, "b.ts:2:c", `c.req.method === "GET"`)).toContain("strong a.ts:2 in a 1/1");
});

test("calling the data itself is reuse, however it was declared", async () => {
    expect(await existing({
        "can.ts": `class CanCan { authorize(user, action) {} }\nexport const { authorize } = new CanCan();`,
        "a.ts": `import { authorize } from "./can";\nexport function a(u) { authorize(u, "create"); }`,
    }, "can.ts:2:authorize", `authorize(user, "create")`)).toEqual([]);
});

test("one comparison with some other value is too thin; two together are logic", async () => {
    const files = {
        "a.ts": `export function f(p, ev) { if (p.x !== ev.x || p.y !== ev.y) {} }\nexport function g(p, ev) { if (p.x !== ev.x || p.y !== ev.y) {} }\nexport function main(p, e) { f(p, e); g(p, e); }`,
    };
    expect(await existing(files, "a.ts:3:p", `p.x !== ev.x`)).toEqual([]);
    expect(await existing(files, "a.ts:3:p", `p.x !== ev.x || p.y !== ev.y`)).toEqual([
        "strong a.ts:1 in f 2/2",
        "strong a.ts:2 in g 2/2",
    ]);
});

test("a condition and its opposite are the same check: === and !==, x and !x", async () => {
    // Hono: `!== GET && !== HEAD` in one middleware, `=== GET || === HEAD` in
    // another. An agent asking with one form missed every copy in the other.
    const files = {
        "a.ts": `export function a(m) { if (!(m.method === "GET" || m.method === "HEAD")) return; }\nexport function b(m) { if (m.method !== "GET" && m.method !== "HEAD") return; }\nexport function c(m) { if (!m.ok) return; }\nexport function main(m) { a(m); b(m); c(m); }`,
    };
    expect(await existing(files, "a.ts:4:m", `if (m.method !== "GET" && m.method !== "HEAD") {}`)).toEqual([
        "strong a.ts:1 in a 2/2",
        "strong a.ts:2 in b 2/2",
    ]);
    expect(await existing(files, "a.ts:4:m", `m.method === "GET" || m.method === "HEAD"`)).toEqual([
        "strong a.ts:1 in a 2/2",
        "strong a.ts:2 in b 2/2",
    ]);
});
