/**
 * Tool 1's `uses:` lines: every place that reads a value without passing it
 * on, and how. Decided with Temir on 2026-12-04; built after a subagent test
 * where tool 1 missed every impact that was a plain read (`.host ===`).
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { formatTrace, indexGraph, resolveTarget, traverse, type Graph } from '../../scripts/query';
import { usesLine } from '../../scripts/query/uses';
import { fixtureDir } from '../engine/helpers';

async function graphOf(files: Record<string, string>): Promise<{ graph: Graph; done: () => Promise<void> }> {
    const dir = await fixtureDir(files);
    const graph = (await analyse(dir)).graph as Graph;
    return { graph, done: () => rm(dir, { recursive: true, force: true }) };
}

test("the design example: checked, a field read, passed, changed — and the flow below", async () => {
    const { graph, done } = await graphOf({
        "a.ts": `export function f(res, h) {\nconst body = res.body;\nif (res) {}\nexpect(res.status);\nres.headers = h;\nreturn body.title === "x";\n}`,
    });
    const [res] = resolveTarget(graph, "a.ts:1:res");
    const lines = formatTrace(graph, traverse(graph, indexGraph(graph), res!), { uses: true });
    await done();
    expect(lines).toEqual([
        "res [param] (a.ts:1)",
        "    uses: checked (3) · changed .headers (5)",
        "  -> [part .body] via `const body = res.body;` body [variable] (a.ts:2)",
        '      uses: .title compared === "x" (6)',
        "    -> returned by f [function] (a.ts:1) — returned at line 6",
        // Passed to a call nothing takes the result of: where it ends.
        "  -> [part .status] via `expect(res.status);` expect() [call] (a.ts:4)",
    ]);
});

test("a function's results name the function, and keep the field even when the argument is long", async () => {
    const { graph, done } = await graphOf({
        "d.ts": `export function parseDomain(url) { return { host: url }; }`,
        "a.ts": `import { parseDomain } from "./d";\nexport function a(ctx, env) { return ctx.hostname !== parseDomain(env.URL).host; }`,
        "b.ts": `import { parseDomain } from "./d";\nexport function b(window) { return parseDomain(window.location.hostname).custom; }`,
    });
    const [fn] = resolveTarget(graph, "d.ts:parseDomain");
    const line = usesLine(graph, fn!);
    await done();
    expect(line).toContain("parseDomain(env.URL).host compared !== ctx.hostname (a.ts:2)");
    expect(line).toContain("parseDomain(window.location.host…).custom read (b.ts:2)");
});

test("test files are counted, not listed, unless asked", async () => {
    const { graph, done } = await graphOf({
        "lib.ts": `export const LIMIT = 3;\nexport function f() { return LIMIT > 1; }`,
        "lib.test.ts": `import { LIMIT } from "./lib";\nexpect(LIMIT === 3);\nif (LIMIT) {}`,
    });
    const [limit] = resolveTarget(graph, "lib.ts:LIMIT");
    const hidden = usesLine(graph, limit!);
    const shown = usesLine(graph, limit!, { tests: true });
    await done();
    expect(hidden).toBe("uses: compared > 1 (2); also used in 2 test lines (ask with tests: true to see them)");
    expect(shown).toContain("checked (lib.test.ts:3)");
});

test("a call on the value points to the project's own method", async () => {
    const { graph, done } = await graphOf({
        "m.ts": `export class User { save() { return 1; } }\nexport function f(u: User) { u.save(); }`,
    });
    const [u] = resolveTarget(graph, "m.ts:2:u");
    const line = usesLine(graph, u!);
    await done();
    expect(line).toBe("uses: calls .save() → m.ts:1 (2)");
});

test("concise: steps into test files are left out with their branches, and counted", async () => {
    const { graph, done } = await graphOf({
        "lib.ts": `export const LIMIT = 3;\nexport function f() { const n = LIMIT; return n > 1; }`,
        "lib.test.ts": `import { LIMIT } from "./lib";\nconst copy = LIMIT;\nconst again = copy;`,
    });
    const [limit] = resolveTarget(graph, "lib.ts:1:LIMIT");
    const lines = formatTrace(graph, traverse(graph, indexGraph(graph), limit!), { uses: true, concise: true });
    await done();
    expect(lines.some((l) => l.includes("lib.test.ts"))).toBe(false);
    expect(lines).toContain("(1 step into test files left out — ask with tests: true to see them)");
    expect(lines.some((l) => l.includes("n [variable] (lib.ts:2)"))).toBe(true);
});

test("concise: a branch repeating an earlier one line for line is collapsed to its first line", async () => {
    // `pick` returns its argument, so both call results carry `v` the same way
    // and the branch after each one is the same.
    const { graph, done } = await graphOf({
        "a.ts": `function pick(x) { return x; }\nexport function f(v) {\nconst a = pick(v);\nconst b = pick(v);\nconst a1 = a; const a2 = a1; const a3 = a2;\nconst b1 = b; const b2 = b1; const b3 = b2;\n}`,
    });
    const [v] = resolveTarget(graph, "a.ts:2:v");
    const full = formatTrace(graph, traverse(graph, indexGraph(graph), v!), { uses: true });
    const concise = formatTrace(graph, traverse(graph, indexGraph(graph), v!), { uses: true, concise: true });
    await done();
    expect(concise.length).toBeLessThanOrEqual(full.length);
    for (const line of concise) if (line.endsWith("same steps as shown above")) expect(full.some((f) => line.startsWith(f))).toBe(true);
});
