/**
 * A function handed to a call we can't see into, whose result is kept:
 * `const C = wrap((props) => ...)`. The wrapper may hand back that very
 * function (or one that calls it), so calls of `C` — `<C a={x} />` included —
 * may reach it: a guess, so inferred, never proven.
 */
import { expect, test } from 'bun:test';
import { graphOf } from './helpers';
import { type Graph, indexGraph, resolveTarget, traverse } from '../../scripts/query';

const lines = (...l: string[]) => l.join("\n");

async function reachIn(files: Record<string, string>, address: string, strict = false): Promise<string[]> {
    const { graph, done } = await graphOf(files);
    await done();
    const [start] = resolveTarget(graph as Graph, address);
    expect(start).toBeDefined();
    const result = traverse(graph as Graph, indexGraph(graph as Graph), start!, { direction: "forward", strict, maxDepth: 30, maxNodes: 1000 });
    return [...new Set(result.steps.map((s) => `${s.node.file.split("/").pop()}:${s.node.name}@${s.node.line}`))].sort();
}

const WRAPPED = lines(
    "import { wrap } from 'some-lib';",                                         // 1
    "export const Tip = wrap((props: { side: number }, ref: unknown) => {",     // 2
    "  const offset = props.side;",                                             // 3
    "  return <div>{offset}</div>;",                                            // 4
    "});",
    "export const Box = wrap(function Box({ label }: { label: string }) {",     // 6
    "  const text = label;",                                                    // 7
    "  return <p>{text}</p>;",                                                  // 8
    "});",
);

test("wrapped: a prop reaches the inner function of an imported wrapped component, inferred", async () => {
    const files = {
        "tip.tsx": WRAPPED,
        "use.tsx": lines(
            "import { Tip, Box } from './tip';",                     // 1
            "export function page(gap: number, name: string) {",     // 2
            "  return [<Tip side={gap} />, <Box label={name} />];", // 3
            "}",
        ),
    };
    const gap = await reachIn(files, "use.tsx:2:gap");
    expect(gap).toContain("tip.tsx:offset@3");
    const name = await reachIn(files, "use.tsx:2:name");
    expect(name).toContain("tip.tsx:text@7");
    // A guess: a strict trace doesn't take it.
    expect(await reachIn(files, "use.tsx:2:gap", true)).not.toContain("tip.tsx:offset@3");
});

test("wrapped: a plain call of the wrapped value reaches the inner function too", async () => {
    const found = await reachIn({
        "m.ts": lines(
            "import { once } from 'some-lib';",                           // 1
            "const run = once((x: string) => { const out = x });",        // 2
            "export function go(secret: string) { run(secret) }",         // 3
        ),
    }, "m.ts:3:secret");
    expect(found).toContain("m.ts:out@2");
});

test("wrapped: a wrapper around a wrapper, and the guess stays bounded", async () => {
    const src = lines(
        "import { outer, inner, make } from 'some-lib';",                                  // 1
        "const Both = outer(inner((p: { v: string }) => { const deep = p.v }));",           // 2
        "const box = make((y: string) => { const field = y });",                            // 3
        "export function go(secret: string, other: string) { Both({ v: secret }); box.run(other) }", // 4
    );
    expect(await reachIn({ "m.ts": src }, "m.ts:4:secret")).toContain("m.ts:deep@2");
    // `box.run`: a property of what `make` gave back, not the function handed to it.
    expect(await reachIn({ "m.ts": src }, "m.ts:4:other")).not.toContain("m.ts:field@3");
});

test("wrapped: an imported function of ours is still an ordinary, proven call", async () => {
    const files = {
        "lib.ts": "export function take(x: string) { const got = x }",
        "use.ts": lines("import { take } from './lib';", "export function go(secret: string) { take(secret) }"),
    };
    expect(await reachIn(files, "use.ts:2:secret", true)).toContain("lib.ts:got@1");
});

test("wrapped: a function only inside an object argument is no guess at the result", async () => {
    const src = lines(
        "import { configure } from 'some-lib';",                                               // 1
        "const Styled = configure({ check: (prop: string) => { const seen = prop } });",       // 2
        "export function go(secret: string) { Styled(secret) }",                               // 3
    );
    expect(await reachIn({ "m.ts": src }, "m.ts:3:secret")).not.toContain("m.ts:seen@2");
});

test("wrapped: a part of the wrapper's result is no guess at the function either", async () => {
    const src = lines(
        "import { api } from 'some-lib';",                                                    // 1
        "const { list } = api((key: string) => { const one = key });",                        // 2
        "const read = api((id: string) => { const two = id }).read;",                         // 3
        "const whole = await api((v: string) => { const three = v });",                       // 4
        "export function go(s: string) { list(s); read(s); whole(s) }",                       // 5
    );
    const found = await reachIn({ "m.ts": src }, "m.ts:5:s");
    expect(found).not.toContain("m.ts:one@2");
    expect(found).not.toContain("m.ts:two@3");
    // Awaited, it is still the whole result.
    expect(found).toContain("m.ts:three@4");
});

test("wrapped: a property of a value kept in a Map is still only that property", async () => {
    // `seen.get(k).run`: what was stored with `seen.set(k, made)` is the
    // element, and `.run` is a property of it, not the element itself. Losing
    // that made `.run` look like a call of `made`, the wrapper's whole result.
    const src = lines(
        "import { lazy } from 'some-lib';",                                                         // 1
        "type S = { run(v: string): void };",                                                       // 2
        "function convert(key: string, seen: Map<string, S>): S {",                                // 3
        "  const done = seen.get(key);",                                                            // 4
        "  if (done) return done;",                                                                 // 5
        "  const made = lazy((v: string) => { const inside = v });",                                // 6
        "  seen.set(key, made);",                                                                   // 7
        "  return convert(key, seen);",                                                             // 8
        "}",
        "const schema = convert('a', new Map());",                                                  // 10
        "export function go(s: string) { schema.run(s) }",                                          // 11
    );
    expect(await reachIn({ "m.ts": src }, "m.ts:11:s")).not.toContain("m.ts:inside@6");
});
