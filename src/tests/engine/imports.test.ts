/**
 * Imports across files: resolving a specifier to a file, and the counts of
 * what linked and what didn't.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse, resolveImport } from '../../scripts/analyse';
import { crossFileEdges, crossFileEdgesMarked, FILES, fixtureDir } from './helpers';

test("an import specifier with a real extension resolves as written", () => {
    expect(resolveImport("/p/exact.js", FILES)).toBe("/p/exact.js");
});

test("an extensionless import picks up the extension", () => {
    expect(resolveImport("/p/plain", FILES)).toBe("/p/plain.ts");
});

// The shape behind all 365 Hono failures: `./util` means `./util/index.ts`.
// Asserting membership as well as equality is deliberate — the first draft
// checked `base + "/index" + ext` but returned `base + "index" + ext`, so it
// found the file and handed back a path that was never in the set. That fails
// exactly like not resolving at all, and the equality check alone is what would
// have caught it.
test("a directory import resolves to its index file", () => {
    const hit = resolveImport("/p/util", FILES);
    expect(hit).toBe("/p/util/index.ts");
    expect(FILES.has(hit!)).toBe(true);
});

// TypeScript doesn't rewrite import paths when it compiles, so an ESM source
// names the file that will exist at runtime — `./helper.js` for helper.ts.
test("a .js specifier resolves to the .ts file it was compiled from", () => {
    expect(resolveImport("/p/helper.js", FILES)).toBe("/p/helper.ts");
});

// Order matters where both could match: Node and TypeScript both prefer the
// file, and case 4 must stay last so a project where the .js genuinely exists
// links to that rather than to a same-named .ts.
test("a file beats a directory of the same name", () => {
    expect(resolveImport("/p/both", FILES)).toBe("/p/both.ts");
});

test("a real .js file beats its .ts sibling", () => {
    expect(resolveImport("/p/exact.js", new Set(["/p/exact.js", "/p/exact.ts"]))).toBe("/p/exact.js");
});

test("an import that names nothing analysed resolves to undefined", () => {
    expect(resolveImport("/p/nope", FILES)).toBeUndefined();
});

// End to end: the point of resolving is that uses recorded against the local
// import binding get moved onto the real declaration, so the edge crosses the
// file boundary. Before this fix the whole graph below was two orphan nodes.
test("a directory import links uses across files", async () => {
    const dir = await fixtureDir({
        "util/index.ts": `export function greet(name) { return name }`,
        "main.ts": `import { greet } from "./util"; const msg = greet("hi");`,
    });
    const { graph, unlinkedImports } = await analyse(dir);

    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const names = graph.edges.map((e) => `${nameById.get(e.source)} -> ${nameById.get(e.target)}`);

    expect(names).toContain("greet -> msg");
    expect(unlinkedImports).toBe(0);

    await rm(dir, { recursive: true, force: true });
});

// The counter's whole job is telling the two apart. `./missing` points inside
// the project and failing it is a bug; "zod" points outside and skipping it is
// correct. Before this they took the same branch and produced the same silence.
test("only local imports count as unlinked, not package imports", async () => {
    const dir = await fixtureDir({
        "main.ts": `import { a } from "./missing"; import { z } from "zod"; const x = a; const y = z;`,
    });
    const { unlinkedImports } = await analyse(dir);

    expect(unlinkedImports).toBe(1);

    await rm(dir, { recursive: true, force: true });
});

test("an argument to an imported function reaches its parameter", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function greet(name) { return name }`,
        "main.ts": `import { greet } from "./util"; const who = "ada"; greet(who);`,
    })).toContain("who -> name");
});

test("arguments to an imported function map by position", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function pair(a, b) { return a }`,
        "main.ts": `import { pair } from "./util"; const x = 1; const y = 2; pair(x, y);`,
    })).toEqual(["x -> a", "y -> b"]);
});

// The design's safety property: an unresolved placeholder keeps its negative
// start, which can't match any node id, so step 4's existing guard drops it.
// Getting this wrong produces no edge — never a wrong one.
test("an import that resolves to nothing ends its argument at the call, no crash", async () => {
    expect(await crossFileEdges({
        "main.ts": `import { greet } from "./nowhere"; const who = "ada"; greet(who);`,
    })).toEqual(["who -> greet()"]);
});

test("an argument with no matching parameter is dropped, not misrouted", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function one(a) { return a }`,
        "main.ts": `import { one } from "./util"; const p = 1; const q = 2; one(p, q);`,
    })).toEqual(["p -> a"]);
});

test("an argument to a package import passes through, inferred", async () => {
    expect(await crossFileEdgesMarked({
        "main.ts": `import { resolve } from "path"; const x = "a"; const out = resolve(x);`,
    })).toEqual(["~x -> out"]);
});

test("a package call nested in another argument passes through to it", async () => {
    expect(await crossFileEdgesMarked({
        "main.ts": `import { resolve } from "path"; const x = "a"; const out = resolve("b", x ?? "c");`,
    })).toEqual(["~x -> out"]);
});

test("an argument with no parameter on a linked import passes through, inferred", async () => {
    expect(await crossFileEdgesMarked({
        "util.ts": `export function one(a) { return a }`,
        "main.ts": `import { one } from "./util"; const p = 1; const q = 2; const r = one(p, q);`,
    })).toContain("~q -> r");
});

// The fallback can be another import's placeholder: `q` passes through the
// package call into `known`'s parameter. Inferred, since it crossed `pkg`.
test("a package call inside a linked import call reaches its parameter, inferred", async () => {
    expect(await crossFileEdgesMarked({
        "util.ts": `export function known(k) { return k }`,
        "main.ts": `import { known } from "./util"; import { pkg } from "pkg"; const q = 1; known(pkg(q));`,
    })).toEqual(["~q -> k"]);
});

// The other way round, `x` lands on a real parameter: that is proven, and the
// pass-through of the result is a separate edge.
test("a linked import call inside a package call stays proven", async () => {
    expect(await crossFileEdgesMarked({
        "util.ts": `export function known(k) { return k }`,
        "main.ts": `import { known } from "./util"; import { pkg } from "pkg"; const x = 1; const y = pkg(known(x));`,
    })).toEqual(["x -> k", "~known -> y"]);
});

// Each call site and each argIndex needs its own placeholder. Share one and
// these two tests are what catches it — the first would collapse to a single
// edge, the second would cross-wire s and t onto the same parameter.
test("two calls to the same imported function both feed its parameter", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function id(v) { return v }`,
        "main.ts": `import { id } from "./util"; const m = 1; const n = 2; id(m); id(n);`,
    })).toEqual(["m -> v", "n -> v"]);
});

test("two imported functions keep their arguments separate", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function f(a) { return a }\nexport function g(b) { return b }`,
        "main.ts": `import { f, g } from "./util"; const s = 1; const t = 2; f(s); g(t);`,
    })).toEqual(["s -> a", "t -> b"]);
});

// A barrel that republishes a dependency's name has no declaration of ours
// behind it, and that is not a miss. Counting it as one made the unlinked
// number climb whenever more imports were resolved into the project: on
// Documenso, resolving workspace packages added ~200 "misses" that were all
// `export { Button } from "react-email"` and the like.
test("a name a barrel forwards from a package is external, not unlinked", async () => {
    const dir = await fixtureDir({
        "components.ts": `export { Button } from "react-email"; export * from "@prisma/client";`,
        "main.ts": `import { Button, User } from "./components"; const a = Button; const b = User;`,
    });
    const { unlinkedImports, imports } = await analyse(dir);

    expect(unlinkedImports).toBe(0);
    expect(imports.external).toBe(2);

    await rm(dir, { recursive: true, force: true });
});
