/**
 * Tool 2, step 3: which places read the same data — same origin, same path.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { relative } from 'path';
import { analyse } from '../../scripts/analyse';
import { buildDataIndex } from '../../scripts/existing/origins';
import { indexGraph, resolveTarget, type Graph } from '../../scripts/query';
import { fixtureDir } from '../engine/helpers';

/** Every place reading the same data as `address`, as `file:line steps`. */
async function sameData(files: Record<string, string>, address: string): Promise<string[]> {
    const dir = await fixtureDir(files);
    const graph = (await analyse(dir)).graph as Graph;
    await rm(dir, { recursive: true, force: true });
    const data = buildDataIndex(graph, indexGraph(graph));
    const [node] = resolveTarget(graph, address);
    if (!node) throw new Error(`no ${address}`);
    const out = data.origins(node).flatMap((origin) => data.places(origin).map((p) =>
        `${relative(graph.root, p.use.file)}:${p.use.line} ${p.path} ${p.steps.join("")} ${p.use.how!.role}`));
    return [...new Set(out)].sort();
}

test("backtest: process.env.ADMIN_EMAILS read in two files, once through a variable", async () => {
    expect(await sameData({
        "auth.ts": `export function isAdmin(email) {\nconst envVar = typeof window === "undefined" ? process.env.ADMIN_EMAILS : process.env.PUBLIC_ADMINS;\nreturn envVar?.split(",").includes(email);\n}`,
        "route.ts": `const list = process.env.ADMIN_EMAILS?.split(",");\nconst port = process.env.PORT;`,
    }, "route.ts:1:list")).toEqual([
        // `list` is computed (split), so it is its own data: only its own reads.
    ]);
    expect(await sameData({
        "auth.ts": `export function isAdmin(email) {\nconst envVar = typeof window === "undefined" ? process.env.ADMIN_EMAILS : process.env.PUBLIC_ADMINS;\nreturn envVar?.split(",").includes(email);\n}`,
        "route.ts": `const raw = process.env.ADMIN_EMAILS;\nconst list = raw?.split(",");\nconst port = process.env.PORT;`,
    }, "route.ts:1:raw")).toEqual([
        // The plain reads that only store it carry no steps; step 4 skips them.
        "auth.ts:2 env.ADMIN_EMAILS  stored",
        'auth.ts:3 env.ADMIN_EMAILS .split(",").includes(email) returned',
        'route.ts:2 env.ADMIN_EMAILS .split(",") stored',
        "route.ts:1 env.ADMIN_EMAILS  stored",
    ].sort());
});

test("a global is addressed as global:name, and its fields are its data", async () => {
    const places = await sameData({
        "a.ts": `const a = process.env.ADMIN_EMAILS.split(",");`,
        "b.ts": `if (process.env.NODE_ENV === "test") {}`,
    }, "global:process");
    expect(places).toEqual([
        'a.ts:1 env.ADMIN_EMAILS .split(",") stored',
        'b.ts:1 env.NODE_ENV  compared',
    ]);
});

test("backtest: a .map callback's item and a for-of item of the same list are the same data", async () => {
    // Provisr: both functions get the same `data` from one caller.
    expect(await sameData({
        "t.ts": `function exposures(d) {\nfor (const rule of d.rules) { if (rule.direction === "ingress") {} }\n}\nfunction View(v) {\nreturn v.rules.map((r) => r.direction === "ingress");\n}\nexport function Page(data) { exposures(data); View(data); }`,
    }, "t.ts:5:r")).toEqual([
        "t.ts:2 rules  iterated",
        "t.ts:2 rules.direction  compared",
        "t.ts:5 rules .map(fn) returned",
        "t.ts:5 rules.direction  compared",
        // `exposures(data)` passes all of data, not data.rules: not listed.
    ].sort());
});

test("computing something new starts new data", async () => {
    expect(await sameData({
        "a.ts": `export function f(email) {\nconst key = email.trim();\nreturn key.length;\n}`,
    }, "a.ts:2:key")).toEqual(["a.ts:3 length  returned"]);
});

test("a project function's result is that function's data, wherever it's called", async () => {
    expect(await sameData({
        "app.ts": `export function load(id) { return { id, body: "" }; }`,
        "a.ts": `import { load } from "./app";\nexport function a() { const res = load(1); return res.body.trim(); }`,
        "b.ts": `import { load } from "./app";\nexport function b() { const r = load(2); return r.body.trim(); }`,
    }, "a.ts:2:res")).toEqual([
        'a.ts:2 body .trim() returned',
        'b.ts:2 body .trim() returned',
    ]);
});

test("test files are never an origin and never a place", async () => {
    expect(await sameData({
        "lib.ts": `export function check(token) { return token.split(".").length; }`,
        "lib.test.ts": `import { check } from "./lib";\nconst t = "a.b.c";\ncheck(t);\nt.split(".");`,
    }, "lib.ts:1:token")).toEqual(['lib.ts:1  .split(".").length returned']);
});
