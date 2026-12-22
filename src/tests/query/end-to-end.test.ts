/**
 * End to end: analyse a real fixture directory, then trace it.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { join } from 'path';
import { analyse } from '../../scripts/analyse';
import { type Graph, indexGraph, resolveTarget, traverse, where } from '../../scripts/query';
import { fixtureDir, names } from './helpers';

/* ------------------------------------------------------------- end to end */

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

test("end to end: vena-trace given a name the file imports traces its declaration", async () => {
    // Outline: `ShareSubscriptionNotificationsTask.ts:loadPublicShare` printed
    // "nothing matching" — the CLI never looked at imports, only the MCP did.
    const dir = await fixtureDir({
        "util.ts": "export function clean(raw) {\n  return raw.trim()\n}\n",
        "main.ts": "import { clean } from \"./util\"\nconst email = clean(process.argv[2])\n",
    });
    const { graph } = await analyse(dir);
    await Bun.write(`${dir}/graph.json`, JSON.stringify(graph));

    const cli = join(import.meta.dir, "../../scripts/query/cli.ts");
    const run = Bun.spawnSync(["bun", cli, "main.ts:clean", `${dir}/graph.json`, "--plain"], { cwd: dir });
    const out = run.stdout.toString();
    expect(run.exitCode).toBe(0);
    expect(out).toContain("main.ts:clean is imported; tracing its declaration, util.ts:1:clean.");
    expect(out).toContain("clean [function] (util.ts:1)");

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
