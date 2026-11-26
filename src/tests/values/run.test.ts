/**
 * --values end to end: a small project with its own tests, traced, its tests
 * run with probes, and the values read back by step.
 */
import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { analyse } from '../../scripts/analyse';
import { type Graph, indexGraph, parseArgs, resolveTarget, traverse } from '../../scripts/query';
import { buildView } from '../../scripts/query/view';
import { collectValues, testArgs } from '../../scripts/values/run';
import { sampleLine, shortPaths } from '../../scripts/values/display';

const CART = `export function lineTotal(price: number, qty: number) {
  const total = price * qty;
  return total;
}
export function cartTotal(items: { price: number; qty: number }[]) {
  let sum = 0;
  for (const item of items) sum += lineTotal(item.price, item.qty);
  return sum;
}
export function refund(price: number) {
  const owed = lineTotal(price, 1);
  return -owed;
}
`;

const TEST = `import { test, expect } from "bun:test";
import { cartTotal } from "./cart";
test("total", () => { expect(cartTotal([{ price: 5, qty: 2 }, { price: 1, qty: 3 }])).toBe(13); });
`;

async function project(files: Record<string, string>) {
    const dir = await mkdtemp(join(tmpdir(), "vena-values-"));
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
    return dir;
}

async function valuesOf(dir: string, address: string) {
    const { graph } = await analyse(dir);
    const index = indexGraph(graph as Graph);
    const [start] = resolveTarget(graph as Graph, address);
    const view = buildView(graph as Graph, index, traverse(graph as Graph, index, start!), { direction: "forward" })!;
    return { view, run: await collectValues(view, dir) };
}

test("values: a trace's steps get the values the tests produced", async () => {
    const dir = await project({ "cart.ts": CART, "cart.test.ts": TEST });
    try {
        const { view, run } = await valuesOf(dir, "cart.ts:2:total");
        expect(run.error).toBeUndefined();
        expect(run.tests).toBe("1 pass, 0 fail");
        expect(run.byStep.get("start")).toEqual({ kind: "recorded", count: 2, samples: ["10", "3"] });
        // returned by lineTotal() → sum in cartTotal: recorded; → owed in refund: never called.
        const names = (hops: typeof view.hops): Record<string, string> => Object.fromEntries(
            hops.flatMap((h) => [[h.name, h.key] as const, ...Object.entries(names(h.children))]));
        const keys = names(view.hops);
        expect(run.byStep.get(keys["lineTotal()"]!)).toEqual({ kind: "recorded", count: 2, samples: ["10", "3"] });
        expect(run.byStep.get(keys["owed"]!)).toEqual({ kind: "never" });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("values: the project's own bun test script decides what runs", async () => {
    const dir = await project({ "package.json": JSON.stringify({ scripts: { test: "bun test ./only" } }) });
    try {
        expect(testArgs(dir)).toEqual(["test", "./only"]);
        await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
        expect(testArgs(dir)).toEqual(["test"]);
        await writeFile(join(dir, "package.json"), "not json");
        expect(testArgs(dir)).toEqual(["test"]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("values: no test run, no values, and it says why", async () => {
    const dir = await project({ "cart.ts": CART, "cart.test.ts": `import "./missing-file";` });
    try {
        const { run } = await valuesOf(dir, "cart.ts:2:total");
        expect(run.byStep.get("start")).toEqual({ kind: "never" });
        expect(run.tests).toBe("0 pass, 1 fail");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("values display: long paths keep their end, repeats go, and it fits a line", () => {
    expect(shortPaths('"/var/folders/8h/x/T/vena-test-1/lib/greet.ts"')).toBe('"…/lib/greet.ts"');
    expect(shortPaths('"https://example.com/a/b/c/d"')).toBe('"https://example.com/a/b/c/d"');
    expect(shortPaths('"src/a.ts"')).toBe('"src/a.ts"');
    expect(sampleLine({ kind: "never" })).toBe("never ran in tests");
    expect(sampleLine({ kind: "recorded", count: 9, samples: ['"/Users/ada/projects/shop/one/x.ts"', '"/tmp/build-1234/checkout/one/x.ts"', "2"] })).toBe('e.g. "…/one/x.ts", 2');
    expect(sampleLine({ kind: "missed", why: "x" })).toBeUndefined();
});

test("parseArgs: --values", () => {
    expect(parseArgs(["x"]).values).toBe(false);
    expect(parseArgs(["x", "--values"]).values).toBe(true);
});

test("values: --run records from any bun command, and a script can just finish", async () => {
    const { runCommand } = await import('../../scripts/values/command');
    const dir = await project({ "cart.ts": CART, "main.ts": `import { cartTotal } from "./cart";\nconsole.log(cartTotal([{ price: 2, qty: 5 }]));\n` });
    try {
        const { graph } = await analyse(dir);
        const index = indexGraph(graph as Graph);
        const [start] = resolveTarget(graph as Graph, "cart.ts:2:total");
        const view = buildView(graph as Graph, index, traverse(graph as Graph, index, start!), { direction: "forward" })!;
        let waited = false;
        const run = await runCommand(view, dir, "bun main.ts > /dev/null", { wait: () => new Promise((resolve) => { waited = true; setTimeout(resolve, 10_000); }) });
        expect(run.finished).toBe(true);
        expect(run.error).toBeUndefined();
        expect(run.byStep.get("start")).toEqual({ kind: "recorded", count: 1, samples: ["10"] });
        expect(run.events.map((e) => e.value)).toContain("10");
        expect(waited).toBe(true);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("parseArgs: --run takes a command", () => {
    expect(parseArgs(["x", "--run", "bun src/server.ts"]).run).toBe("bun src/server.ts");
    expect(() => parseArgs(["x", "--run"])).toThrow("--run needs a command");
});
