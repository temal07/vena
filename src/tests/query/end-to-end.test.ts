/**
 * End to end: analyse a real fixture directory, then trace it.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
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

test("end to end: an address printed by where() resolves on a real graph", async () => {
    const dir = await fixtureDir({ "one.ts": `const a = 1; const b = a;` });
    const { graph } = await analyse(dir);

    const [node] = resolveTarget(graph as Graph, "one.ts:b");
    expect(node).toBeDefined();
    expect(resolveTarget(graph as Graph, where(graph as Graph, node!))).toContain(node!);

    await rm(dir, { recursive: true, force: true });
});
