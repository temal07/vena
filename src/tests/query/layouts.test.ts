/**
 * The two layouts: the readable one for people (pretty.ts) and the plain one
 * agents read, with conditions written the way a reader says them.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { formatTrace, type Graph, indexGraph, parseArgs, readableCondition, resolveTarget, traverse } from '../../scripts/query';
import { isTestFile } from '../../scripts/query/pretty';
import { fixtureDir, prettyOf, RESOLVE } from './helpers';

/* ------------------------------------------------ readable layout (pretty) */

test("pretty: the value's definition, and where each part comes from", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).toContain("= base + ext");
    expect(out).toContain("made from");
    expect(out).toMatch(/ext\s+variable\s+:5/);
    expect(out).toContain("= one of EXTS");
    expect(out).toContain('EXTS[…] :2 = [".ts", ".js"]');
    expect(out).toMatch(/base\s+param of resolve\(\)/);
    expect(out).toContain("passed in as spec");
});

test("pretty: a return shows its own line and the conditions it runs under", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).toContain("returned by resolve()  :7");
    expect(out).toContain("only if not files.has(base) and files.has(candidate)");
    expect(out).toContain("found  :11");
});

test("pretty: hops into test files are counted, not shown", async () => {
    const out = await prettyOf("m.ts:candidate");
    expect(out).not.toContain("hit");
    expect(out).toContain("+1 in tests");
});

test("plain: conditions and the return line are appended to the hop", async () => {
    const dir = await fixtureDir({ "m.ts": RESOLVE });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const [start] = resolveTarget(graph as Graph, "m.ts:candidate");
    const lines = formatTrace(graph as Graph, traverse(graph as Graph, indexGraph(graph as Graph), start!));
    expect(lines.find((l) => l.includes("returned by resolve"))).toContain("— returned at line 7 only if not files.has(base) and files.has(candidate)");
});

test("conditions read the way a person says them", () => {
    expect(readableCondition("not !ready")).toBe("ready");
    expect(readableCondition("not a !== b")).toBe("a === b");
    expect(readableCondition("not (x === 1)")).toBe("x !== 1");
    expect(readableCondition("not a && b")).toBe("not (a && b)");
    // The `!` is only the first operand's: the whole test is negated.
    expect(readableCondition("not !a.b || c === 0")).toBe("not (!a.b || c === 0)");
    expect(readableCondition("not !(a || b)")).toBe("a || b");
    expect(readableCondition("not !f(a, b)")).toBe("f(a, b)");
    expect(readableCondition("files.has(c)")).toBe("files.has(c)");
});

// Vena on its own code showed `if (!holder || !index.byId.has(id)) continue;`
// as "only if holder || !index.byId.has(id)": the first `!` was taken as the
// whole test's, so the `||` that follows was read as not negated.
test("a `!` on the first operand alone is not dropped as the whole test's", () => {
    expect(readableCondition("not !holder || !index.byId.has(id)")).toBe("not (!holder || !index.byId.has(id))");
    expect(readableCondition("not !a && b")).toBe("not (!a && b)");
    expect(readableCondition("not !xs.some((x) => x === 1)")).toBe("xs.some((x) => x === 1)");
    expect(readableCondition("not !(a || b)")).toBe("a || b");
    // An operator inside a string, or the `?` of `?.`, joins nothing.
    expect(readableCondition('not !s.includes("a || b")')).toBe('s.includes("a || b")');
    expect(readableCondition("not !a?.b")).toBe("a?.b");
    expect(readableCondition("not !a ? b : c")).toBe("not (!a ? b : c)");
});

test("test files are recognised by name and folder", () => {
    expect(isTestFile("/p/src/a.test.ts")).toBe(true);
    expect(isTestFile("/p/src/tests/a.ts")).toBe(true);
    expect(isTestFile("/p/src/__tests__/a.tsx")).toBe(true);
    expect(isTestFile("/p/src/contest.ts")).toBe(false);
});

test("parseArgs: --plain, --pretty and --tests", () => {
    expect(parseArgs(["a.ts:1", "--plain"]).pretty).toBe(false);
    expect(parseArgs(["a.ts:1", "--pretty", "--tests"])).toMatchObject({ pretty: true, tests: true });
    expect(parseArgs(["a.ts:1"]).pretty).toBeUndefined();
});
