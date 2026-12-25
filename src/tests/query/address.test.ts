/**
 * Addresses: `file:line`, `file:name`, `file:line:name` and bare names, and
 * a line that declares nothing (the flow through it instead).
 */
import { expect, test } from 'bun:test';
import { addressProblem, matchList, MATCH_LIST_LIMIT, nearestNamed, resolveImported, resolveLine, resolveTarget, where, type Graph, type GraphNode } from '../../scripts/query';
import { GRAPH, graphOf } from './helpers';

/* ---------------------------------------------------------- resolveTarget */

test("resolveTarget: a bare name matches every node with that name", () => {
    expect(resolveTarget(GRAPH, "shared")).toHaveLength(2);
});

test("resolveTarget: file:line picks exactly one of two same-named nodes", () => {
    const found = resolveTarget(GRAPH, "b.ts:3");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/b.ts");
});

test("resolveTarget: file:name picks exactly one of two same-named nodes", () => {
    const found = resolveTarget(GRAPH, "a.ts:shared");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/a.ts");
});

test("resolveTarget: a partial filename does not match on a non-segment boundary", () => {
    // `.ts` and `ts` are suffixes of both files but not whole trailing segments.
    expect(resolveTarget(GRAPH, ".ts:3")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "ts:shared")).toHaveLength(0);
});

test("resolveTarget: an absolute path works as well as a relative one", () => {
    expect(resolveTarget(GRAPH, "/p/b.ts:3")).toHaveLength(1);
});

// Agents write the name after the line — `index.ts:33:operation` — which split on
// the last colon looked for a file called `index.ts:33`.
test("resolveTarget: file:line:name picks the node with that name on that line", () => {
    const found = resolveTarget(GRAPH, "a.ts:3:shared");
    expect(found).toHaveLength(1);
    expect(found[0]!.file).toBe("/p/a.ts");
    expect(resolveTarget(GRAPH, "a.ts:2:y").map((n) => n.name)).toEqual(["y"]);
});

test("resolveTarget: file:line:name needs both to match", () => {
    expect(resolveTarget(GRAPH, "a.ts:3:x")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "b.ts:3:x")).toHaveLength(0);
});

// A line number off by a few is the usual mistake; the name says what was meant.
test("nearestNamed: the closest same-named declaration in that file", () => {
    expect(nearestNamed(GRAPH, "a.ts:9:y")?.line).toBe(2);
    expect(nearestNamed(GRAPH, "b.ts:1:shared")?.file).toBe("/p/b.ts");
    expect(nearestNamed(GRAPH, "a.ts:2:nope")).toBeUndefined();
    expect(nearestNamed(GRAPH, "a.ts:y")).toBeUndefined();
});

test("resolveTarget: no match returns empty rather than throwing", () => {
    expect(resolveTarget(GRAPH, "nope")).toHaveLength(0);
    expect(resolveTarget(GRAPH, "a.ts:999")).toHaveLength(0);
});

test("where: prints the address resolveTarget accepts, so output round-trips", () => {
    const node = resolveTarget(GRAPH, "b.ts:3")[0]!;
    const printed = where(GRAPH, node);
    expect(printed).toBe("b.ts:3");
    expect(resolveTarget(GRAPH, printed)).toEqual([node]);
});

/* ------------------------------------------- a line that declares nothing */

test("resolveLine: a line with flow through it gives that flow's edges", async () => {
    const { graph, done } = await graphOf({
        "a.ts": [
            "function load(id) {",     // 1
            "  return id",             // 2
            "}",                       // 3
            "function f(share) {",     // 4
            "  const r = load(",       // 5
            "    share.id,",           // 6
            "  )",                     // 7
            "  return r",              // 8
            "}",                       // 9
        ].join("\n"),
    });
    expect(resolveTarget(graph, "a.ts:6")).toEqual([]);
    const answer = resolveLine(graph, "a.ts:6")!;
    const names = answer.through.map((e) => {
        const byId = new Map(graph.nodes.map((n) => [n.id, n.name]));
        return `${byId.get(e.source)} -> ${byId.get(e.target)}`;
    });
    expect(names).toEqual(["share -> id"]);
    await done();
});

test("resolveLine: a line with no flow through it gives the values it reads", async () => {
    const { graph, done } = await graphOf({
        "a.ts": [
            "function g() {",          // 1
            "  const user = 1",        // 2
            "  ctx().auth = {",        // 3
            "    user,",               // 4
            "  }",                     // 5
            "}",                       // 6
        ].join("\n"),
    });
    const answer = resolveLine(graph, "a.ts:4")!;
    expect(answer.through).toEqual([]);
    expect(answer.used.map((n) => `${n.name}@${n.line}`)).toEqual(["user@2"]);
    await done();
});

test("resolveLine: an address that isn't file:line, or a line that reads nothing, gives nothing", async () => {
    const { graph, done } = await graphOf({ "a.ts": "const a = 1\n\nconst b = 2\n" });
    expect(resolveLine(graph, "a")).toBeUndefined();
    expect(resolveLine(graph, "a.ts:2")).toBeUndefined();
    await done();
});

/* ------------------------------------------------ addresses name a file */

/* -------------------------------------------------------- resolveImported */

const IMPORTS = {
    "util.ts": "export function clean(raw) {\n  return raw.trim()\n}\n",
    "main.ts": "import { clean } from \"./util\"\nconst email = clean(process.argv[2])\n",
};

test("resolveImported: a name the file imports gives its declaration in the other file", async () => {
    const { graph, done } = await graphOf(IMPORTS);
    expect(resolveTarget(graph, "main.ts:clean")).toEqual([]);
    const found = resolveImported(graph, "main.ts:clean");
    expect(found.map(({ node, local }) => `${where(graph, node)}:${node.name} as ${local}`)).toEqual(["util.ts:1:clean as clean"]);
    await done();
});

test("resolveImported: a name the file declares, doesn't import, or a line gives nothing", async () => {
    const { graph, done } = await graphOf(IMPORTS);
    expect(resolveImported(graph, "util.ts:clean")).toEqual([]);
    expect(resolveImported(graph, "main.ts:trim")).toEqual([]);
    expect(resolveImported(graph, "main.ts:1")).toEqual([]);
    await done();
});

test("addressProblem: a bare name is refused, any address with a file is not", () => {
    expect(addressProblem("res")).toContain("names no file");
    expect(addressProblem("a.ts:res")).toBeUndefined();
    expect(addressProblem("a.ts:3")).toBeUndefined();
    expect(addressProblem("src/a.ts:3:res")).toBeUndefined();
});

test("matchList: lists up to the limit, then says how many more", () => {
    const many: Graph = {
        root: "/p",
        nodes: Array.from({ length: 25 }, (_, i) =>
            ({ id: `/p/t.ts:${i}`, name: "res", kind: "variable", file: "/p/t.ts", line: i + 1, start: i }) as GraphNode),
        edges: [],
    };
    const lines = matchList(many, resolveTarget(many, "t.ts:res"));
    expect(lines).toHaveLength(MATCH_LIST_LIMIT + 1);
    expect(lines[0]).toBe("  t.ts:1:res [variable]");
    expect(lines.at(-1)).toContain("and 5 more");
    expect(matchList(many, resolveTarget(many, "t.ts:res").slice(0, 3))).toHaveLength(3);
});
