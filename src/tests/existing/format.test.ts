/**
 * Tool 2, step 5: the answer as the agent reads it.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { formatExisting } from '../../scripts/existing/format';
import { findExisting } from '../../scripts/existing/match';
import { buildDataIndex } from '../../scripts/existing/origins';
import { indexGraph, resolveTarget, type Graph } from '../../scripts/query';
import { fixtureDir } from '../engine/helpers';

async function answer(files: Record<string, string>, address: string, code: string): Promise<string> {
    const dir = await fixtureDir(files);
    const graph = (await analyse(dir)).graph as Graph;
    const index = indexGraph(graph);
    const [target] = resolveTarget(graph, address);
    // Formatted before the fixture goes: matches quote a line of real code.
    const text = formatExisting(graph, findExisting(graph, index, buildDataIndex(graph, index), target!, code));
    await rm(dir, { recursive: true, force: true });
    return text;
}

const FILES = {
    "auth.ts": `export function isAdmin(email) {\n  const list = process.env.ADMINS?.split(",") ?? [];\n  return list.includes(email);\n}`,
    "format.ts": `export function cents(n) {\n  return (n / 100).toFixed(2);\n}`,
    "csv.ts": `export function row(order) { return order.id; }`,
};

test("a strong match: place, function, N of M, the steps and one line of code; then the coverage line", async () => {
    expect(await answer(FILES, "global:process", `const admins = process.env.ADMINS?.split(",") ?? [];`)).toBe([
        "Already done to this data (1):",
        "  auth.ts:2  in isAdmin(email)  matches 2 of 2 steps",
        '    steps: .split(",") → defaulted ?? _',
        '    > const list = process.env.ADMINS?.split(",") ?? [];',
        "",
        "Helpers doing these steps to other data: none.",
        "",
        "Checked 3 files. Steps in your code through calls Vena can't see into: 0.",
    ].join("\n"));
});

test("a helper match shows the line that does the step, not the signature", async () => {
    const text = await answer(FILES, "csv.ts:1:order", `(order.totalCents / 100).toFixed(2)`);
    expect(text).toContain("Already done to this data: none.");
    expect(text).toContain("Helpers doing these steps to other data (1):\n  format.ts:1-3  in cents(n)  matches 1 of 1 steps");
    expect(text).toContain("    > return (n / 100).toFixed(2);");
});

test("nothing found is said outright, with the coverage line", async () => {
    expect(await answer(FILES, "csv.ts:1:order", `order.id.split("-").reverse()`)).toBe([
        "Nothing in the project already does these steps to this data (2 steps compared).",
        "",
        "Checked 3 files. Steps in your code through calls Vena can't see into: 0.",
    ].join("\n"));
});
