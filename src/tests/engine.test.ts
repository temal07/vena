import { test, expect } from 'bun:test';
import { parse } from "@typescript-eslint/typescript-estree"
import { collectVariables } from '../scripts/engine';
import { isProjectSource, allowsJsx, analyse, resolveImport, aliasCandidates, parseJsonc } from '../scripts/analyse';
import { tmpdir } from 'os';
import { rm } from 'fs/promises';

// A function to flatten the messy output into the 
// thing you want to assert on

function edges(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            // one use can feed several declarations — flatten to one string each
            for (const fed of use.feeds ?? []) output.push(`${decl.name} -> ${fed.name}`)
        }
    }
    return output.sort();
}


test("a call result feeds the variable it's assigned to", () => {
    expect(edges(`function foo() { return 1; } const x = foo();`)).toEqual([
        "foo -> x",
    ]);
});

test("argument flows into the matching parameter", () => {
    expect(edges(`function foo(p){ return p } const z = 2; const a = foo(z);`))
      .toEqual(["foo -> a", "z -> p"]);
  });
  
test("inner scope shadows outer", () => {
    expect(edges(`const x = 1; function f(){ const x = 2; const y = x; }`))
        .toEqual(["x -> y"]);
});

test("nested calls chain through parameters", () => {
    expect(edges(`function id(p){return p} function wrap(q){return q} const z=1; const a = wrap(id(z));`))
        .toEqual(["id -> q", "wrap -> a", "z -> p"]);
});

// `edges` only sees uses that carry a feeds edge. Some gaps are about the use
// being dropped entirely, with no edge involved — count uses per name instead.
function useCounts(source: string): Record<string, number> {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");

    const counts: Record<string, number> = {};
    for (const decl of results.declarations) {
        counts[decl.name] = (counts[decl.name] ?? 0) + decl.uses.length;
    }
    return counts;
}

// ---------------------------------------------------------------------------
// Known gaps — see NOTES.md. Each is written as it should behave once fixed.
// Drop the `.todo` when you take one on; the test then tells you if you're done.
// ---------------------------------------------------------------------------

// Gap 1 — method calls don't reach parameters.
// Only the argument->parameter hop is asserted: what else the call site should
// emit (`score -> out`? `r -> out`?) is still an open design question, so this
// deliberately uses toContain rather than pinning the whole edge set.
test("a method call traces its argument into the method's parameter", () => {
    expect(edges(`class R { score(p) { return p } } const r = new R(); const z = 1; const out = r.score(z);`))
        .toContain("z -> p");
});

// Gap 3 — classes, methods, and catch params used to push straight into
// `results.declarations` instead of onto the scope stack, so they became nodes
// no use could ever resolve against. They now push onto the current scope like
// every other binding.
test("a class is resolvable as a use", () => {
    expect(edges(`class R {} const r = R;`)).toEqual(["R -> r"]);
});

test("a catch parameter is resolvable as a use", () => {
    expect(edges(`try {} catch (err) { const e = err; }`)).toEqual(["err -> e"]);
});

// TS type declarations are the third member of this family, but they need a
// decision first: `TSTypeAnnotation` is skipped on purpose (engine.ts) to keep
// annotations out of the graph. Putting types on the scope stack alone won't
// make `const x: Result` resolve — that's a separate call about whether type
// references belong in a data-flow graph at all.

// Gap 4 — the feed target used to be "the last declaration in scope", which
// was wrong two ways: a pattern binding several names only stamped one, and a
// multi-declarator statement stamped the *statement's* last name rather than
// the declarator's own. The second case produced an actively wrong edge, so
// it's tested here alongside the filed one.
test("destructuring binds every name, not just the last", () => {
    expect(edges(`function foo(){return 1} const { a, b } = foo();`))
        .toEqual(["foo -> a", "foo -> b"]);
});

test("each declarator feeds its own name, not the statement's last", () => {
    expect(edges(`function f(){return 1} function g(){return 2} const a = f(), b = 9, c = g();`))
        .toEqual(["f -> a", "g -> c"]);
});

test("a nested pattern binds its leaves, not the intermediate key", () => {
    expect(edges(`function foo(){return 1} const { a: { c }, b } = foo();`))
        .toEqual(["foo -> b", "foo -> c"]);
});

// Loop traversal order — not a hoisting gap, despite looking like one. The
// generic walk recurses over `Object.values(node)`, and typescript-estree
// emits properties alphabetically, so `body` came before `init`/`left`/`test`/
// `update` and the body was walked before the loop variable existed. The loop
// statements now name their children in source order (engine.ts). The `for...of`
// case is the guard on `left` being walked before `body`, and on `right` too.
test("a loop body sees the loop variable", () => {
    expect(edges(`for (let i = 0; i < 3; i++) { const b = i; }`)).toEqual(["i -> b"]);
});

test("a for...of body sees the loop variable", () => {
    expect(edges(`const xs = [1]; for (const x of xs) { const b = x; }`))
        .toEqual(["x -> b", "xs -> x"]);
});

// Gap 2 — a use reached before its declaration used to resolve to nothing and
// be silently discarded. It is now held in `pendingUses` with a snapshot of the
// scopes visible from that spot, and the lookup is retried once the walk is
// over. Not a second walk: the snapshot's Scope objects are the live ones, so
// their declarations finish filling on their own.
test("a call above a hoisted function still records a use", () => {
    expect(useCounts(`foo(); function foo(p) {}`).foo).toBe(1);
});

test("a forward reference resolves to the later declaration", () => {
    expect(edges(`const a = b; const b = 2;`)).toEqual(["b -> a"]);
});

// The guard on the retry being *scoped* rather than a name match over the whole
// file: `y`'s block was popped before `z` was walked, so it was never on `z`'s
// snapshot and must stay unresolved. Fails if the retry ever searches the live
// stack, or all declarations, instead of `note.chain`.
test("a use does not resolve to a declaration from a closed block", () => {
    expect(edges(`{ const y = 1; } const z = y;`)).toEqual([]);
});

// The guard on one unresolvable name not taking the others down with it: `foo`
// never resolves, but it is only one entry in the retry loop. An early `break`
// there dropped every note behind it.
test("an unresolvable name does not block later deferred uses", () => {
    expect(edges(`foo(); const a = b; const b = 2;`)).toEqual(["b -> a"]);
});

// Gap 5 — only declaration initializers used to set a flow target, so a bare
// `x = foo()` produced nothing. Both identifiers always resolved; what was
// missing was the `feeds` stamp. The AssignmentExpression branch now points
// currentFeedTargets at the thing being written before walking the right side.
test("reassignment produces an edge", () => {
    expect(edges(`function foo(){return 1} let x; x = foo();`)).toEqual(["foo -> x"]);
});

test("a compound assignment feeds its target", () => {
    expect(edges(`function foo(){return 1} let x = 0; x += foo();`)).toEqual(["foo -> x"]);
});

// The guard on `left` being walked before the target is set. Walking it after
// would stamp the write as flowing into itself.
test("an assignment does not feed its target into itself", () => {
    expect(edges(`let x; x = 1;`)).toEqual([]);
});

// A member expression has no binding to point at, so no edge is invented —
// same rule as gap 1's unresolvable method calls.
test("assigning to a property invents no edge", () => {
    expect(edges(`function foo(){return 1} const o = {}; o.p = foo();`)).toEqual([]);
});

// The guard on save/restore. An early version wiped currentFeedTargets to []
// instead of restoring it, which silently dropped the enclosing target for
// everything walked after the assignment — `bar -> a` was the casualty.
// toContain, because the incidental `x -> a` and `foo -> x` are not the point.
test("an assignment restores the enclosing feed target", () => {
    expect(edges(`function foo(){return 1} function bar(){return 2} let x; const a = (x = foo()) + bar();`))
        .toContain("bar -> a");
});

// Chained assignment produces the hops rather than a direct `foo -> x`, which
// query.ts traverses transitively. Documented, not accidental.
test("a chained assignment links through each target", () => {
    expect(edges(`function foo(){return 1} let x; let y; x = y = foo();`))
        .toEqual(["foo -> y", "y -> x"]);
});

// When the left side can't be named, the enclosing target passes through
// rather than being cleared: not knowing where the write lands says nothing
// about where the expression's own value goes. Fails if that falls back to [].
test("an unnameable assignment target keeps the enclosing feed target", () => {
    expect(edges(`function foo(){return 1} const a = (undeclared = foo());`))
        .toContain("foo -> a");
});

// Gap 6 — a non-computed property key is a label, not a reference. Shorthand
// was the visible symptom (key and value are separate nodes at the same
// offset, so the walk recorded `z` twice), but `{ a: b }` was the worse case:
// it invented a use of `a` that isn't in the source. Only a computed key,
// `{ [k]: v }`, really reads a variable — that last test is the guard on the
// `node.computed` check, and it fails if the Property branch skips the key
// unconditionally.
test("a shorthand property records one use, not two", () => {
    expect(edges(`const z = 1; const o = { z };`)).toEqual(["z -> o"]);
});

test("a property key that shadows a variable records no use", () => {
    expect(edges(`const a = 9; const b = 2; const o = { a: b };`)).toEqual(["b -> o"]);
});

test("a computed property key still resolves as a use", () => {
    expect(edges(`const k = "x"; const v = 2; const o = { [k]: v };`))
        .toEqual(["k -> o", "v -> o"]);
});

// Gap 9 — the fourth place gap 6's rule holds, and the one it was never
// applied to: *reading* a member expression. `o.p` had no branch, so the
// generic recursion walked `property` and looked `p` up as a variable. When
// nothing was named `p` that was only noise; when something was, it invented
// an edge. Same fix shape as the Property branch above.
test("a member property that shadows a variable records no use", () => {
    expect(edges(`const p = 99; const o = { p: 1 }; const a = o.p;`)).toEqual(["o -> a"]);
});

test("a computed member property still resolves as a use", () => {
    expect(edges(`const k = "p"; const o = { p: 1 }; const a = o[k];`))
        .toEqual(["k -> a", "o -> a"]);
});

// The guard on the trap in that fix. A method call's edge comes from resolving
// the callee's *property* — `score` — which is exactly what the new branch
// skips. CallExpression therefore walks its own callee rather than delegating
// to the generic walk. Without this test the naive version of gap 9's fix
// silently deletes `score -> out` and the whole suite still passes; that was
// verified, not assumed.
test("a method call still records a use of the method name", () => {
    expect(edges(`class R { score(q) { return q } } const r = new R(); const z = 1; const out = r.score(z);`))
        .toContain("score -> out");
});

// Gap 12 — the same rule a fifth time. TSInterfaceDeclaration pushed its name
// and then fell through to the generic recursion, which walked the body and
// looked every member key up as a variable. Interfaces and type aliases are
// pure type space, so they now return outright; `useCounts` rather than
// `edges` because the damage is a phantom *use*, with or without an edge.
test("an interface member does not use a same-named variable", () => {
    expect(useCounts(`const name = "x"; interface R { name: string; line: number }`).name).toBe(0);
});

test("a type alias member does not use a same-named variable", () => {
    expect(useCounts(`const name = "x"; type T = { name: string }`).name).toBe(0);
});

// Enums are the exception, and the reason the branch had to split rather than
// blanket-return: a member's *name* is a label, but its *initializer* is a
// real value expression. Getting these two backwards — walking `member.id`
// instead of `member.initializer` — passes every other test in this file.
test("an enum member name does not use a same-named variable", () => {
    expect(useCounts(`const A = 9; enum E { A } const z = A;`).A).toBe(1);
});

test("an enum member initializer still resolves", () => {
    expect(useCounts(`const SIZE = 5; enum E { A = SIZE }`).SIZE).toBe(1);
});

// Gap 15 — TSTypeAnnotation covered `x: T`, but type space is reachable by
// several routes that never pass through an annotation node: a `<T>` parameter
// declaration, a type name anywhere (`as Foo`, `as const`, `foo<Bar>()`), and
// an implements clause. Each handed the walker an identifier to look up in the
// *value* scope chain. `T` was the most unresolved name in Hono's library code.
test("a type parameter does not use a same-named variable", () => {
    expect(useCounts(`const T = 9; function f<T>(x: T): T { return x } const z = T;`).T).toBe(1);
});

test("a type reference does not use a same-named variable", () => {
    expect(useCounts(`const Foo = 1; const z = 2; const y = z as Foo;`).Foo).toBe(0);
});

// Asserted on `lookups` rather than `edges`: no variable can be named `const`,
// so the leak never produced an edge — it produced a permanently unresolvable
// lookup, which is invisible to `edges` and inflated the miss count instead.
test("`as const` does not look for a variable named const", () => {
    expect(lookups(`const x = { a: 1 } as const;`).unresolved).toBe(0);
});

test("constructor type arguments are not values", () => {
    expect(useCounts(`const Foo = 1; const m = new Map<string, Foo>();`).Foo).toBe(0);
});

// The guard on not over-skipping. `extends B` names a real runtime value and
// must keep its use; `implements I` has no runtime effect and must not. Both
// sit on the same class declaration, so a fix that skipped type space too
// broadly would take the superclass with it.
test("extends keeps its use while implements does not", () => {
    const counts = useCounts(`class B {} interface I {} class D extends B implements I {} const d = D;`);
    expect(counts.B).toBe(1);
    expect(counts.I).toBe(0);
});

// Gap 7 (import resolution assumes `.ts`) is cross-file, so it can't be tested
// through collectVariables. It needs the `analyze(dir)` extraction out of
// flow.ts and a fixture directory.


// Gap 11 — a use of `console` was counted as a resolution failure, which put a
// permanent floor under the rate and hid real regressions behind it. Names no
// project declares now land in their own `external` bucket, so `unresolved` is
// the only number that moves when coverage actually changes.
function lookups(source: string) {
    const ast = parse(source, { loc: true, range: true });
    return collectVariables(ast as any, "/test.ts").lookups;
}

test("a global is counted as external, not as a failed lookup", () => {
    const l = lookups(`const x = 1; console.log(x);`);
    expect(l.unresolved).toBe(0);
    expect(l.external).toBeGreaterThan(0);
});

test("a name the project should have declared still counts as unresolved", () => {
    const l = lookups(`const a = definitelyNotAGlobal;`);
    expect(l.unresolved).toBe(1);
    expect(l.external).toBe(0);
});

// A declaration in the source shadows the globals list — the set is only
// consulted after the scope chain has already come up empty, so it can never
// mask a real binding.
test("a declared name never falls through to the globals list", () => {
    const l = lookups(`function map(f){ return f } const a = map(1);`);
    expect(l.external).toBe(0);
});

// Gap 10 — IGNORED_DIRS covers the usual homes for vendored code, but a
// checked-in bundle can live anywhere: src/viewer/lib/cytoscape.min.js was
// 8,621 of this repo's 8,876 nodes and swamped every whole-project number.
test("a minified bundle is not project source", () => {
    expect(isProjectSource("src/viewer/lib/cytoscape.min.js")).toBe(false);
    expect(isProjectSource("dist/app.min.mjs")).toBe(false);
});

test("ordinary source under lib/ is still project source", () => {
    expect(isProjectSource("src/viewer/lib/helpers.js")).toBe(true);
    expect(isProjectSource("src/scripts/engine.ts")).toBe(true);
});

test("vendored directories and ambient declarations stay excluded", () => {
    expect(isProjectSource("node_modules/foo/index.js")).toBe(false);
    expect(isProjectSource("src/types/global.d.ts")).toBe(false);
});

// Gap 13 — the glob has always matched `.tsx`/`.jsx`, but `parse` was never
// told, so `<div>` was read as a less-than. `.ts` has to stay false: there
// `<T>expr` is a type assertion, which is the whole reason TypeScript splits
// the two extensions.
test("JSX is enabled for every extension except .ts", () => {
    expect(allowsJsx("a.tsx")).toBe(true);
    expect(allowsJsx("a.jsx")).toBe(true);
    expect(allowsJsx("a.js")).toBe(true);
    expect(allowsJsx("a.ts")).toBe(false);
});

// Gaps 13 and 14, end to end. These are the first tests that run `analyse`
// rather than `collectVariables`, because neither gap is reachable from a
// source string — one is about a file extension and the other about surviving
// a file. Fixtures are written to a temp dir rather than committed: a
// deliberately unparseable `.ts` in the repo would fail `tsc --noEmit`.
async function fixtureDir(files: Record<string, string>): Promise<string> {
    const dir = `${tmpdir()}/vena-test-${crypto.randomUUID()}`;
    for (const [name, body] of Object.entries(files)) {
        await Bun.write(`${dir}/${name}`, body);
    }
    return dir;
}

test("one unparseable file does not take the whole run with it", async () => {
    const dir = await fixtureDir({
        "good.ts": `function foo(){ return 1 } const x = foo();`,
        "broken.ts": `function ( { { const =`,
    });
    const { filesAnalysed, skipped, graph } = await analyse(dir);

    expect(filesAnalysed).toBe(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.file).toEndWith("broken.ts");
    expect(skipped[0]!.reason.length).toBeGreaterThan(0);
    // the good file still produced a graph — a degraded result, not no result
    expect(graph.nodes.map((n) => n.name)).toContain("foo");

    await rm(dir, { recursive: true, force: true });
});

test("a .tsx file is analysed rather than failing to parse", async () => {
    const dir = await fixtureDir({
        "view.tsx": `const cls = "box"; const el = <div className={cls}>hi</div>;`,
    });
    const { filesAnalysed, skipped, graph } = await analyse(dir);

    expect(skipped).toHaveLength(0);
    expect(filesAnalysed).toBe(1);
    expect(graph.nodes.map((n) => n.name)).toContain("cls");

    await rm(dir, { recursive: true, force: true });
});

// Gap 7 — the resolver appended `.ts` to every local import, so anything that
// wasn't literally `<base>.ts` silently failed to link. On Hono that was 365 of
// 1,505 specifiers (24.3%), every one of them a directory import, and the graph
// reported nothing: a missing cross-file edge looks exactly like two things that
// never touched. `resolveImport` is checked against a Set rather than the disk
// because the question is "did we analyse this file?", not "does this exist?" —
// a `.d.ts` exists but isProjectSource excluded it, so linking to it would point
// at a node the graph doesn't contain. That also makes these tests pure.
const FILES = new Set([
    "/p/exact.js",
    "/p/plain.ts",
    "/p/util/index.ts",
    "/p/helper.ts",
    "/p/both.ts",
    "/p/both/index.ts",
]);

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

// Gap 16 — a call to an imported function used to drop every argument. The
// callee resolved to the local import binding, which has no `params`, so
// `currentFeedTargets` became `[]` and the interprocedural chain stopped dead
// at the file boundary. On Hono that was 272 call sites. The fix defers the
// feed: the placeholder carries a negative `start` (no real declaration has
// one — starts are byte offsets), and `analyse` rewrites it once the import
// has been linked to the file that actually declares the function.
//
// These have to go through `analyse`; `collectVariables` sees one file and
// cannot express the gap at all.
async function crossFileEdges(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const names = graph.edges.map((e) => `${nameById.get(e.source)} -> ${nameById.get(e.target)}`);
    await rm(dir, { recursive: true, force: true });
    return names.sort();
}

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
test("an import that resolves to nothing produces no edge and no crash", async () => {
    expect(await crossFileEdges({
        "main.ts": `import { greet } from "./nowhere"; const who = "ada"; greet(who);`,
    })).toEqual([]);
});

test("an argument with no matching parameter is dropped, not misrouted", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function one(a) { return a }`,
        "main.ts": `import { one } from "./util"; const p = 1; const q = 2; one(p, q);`,
    })).toEqual(["p -> a"]);
});

// A deferred argument that never finds a parameter falls back to gap 18's
// pass-through, exactly as a call that was never deferred would. It used to
// vanish, so every call into a package (`path`, `fs`, any npm import) dropped
// its arguments while built-ins like `atob` kept theirs.
/** Like crossFileEdges, with `~` marking inferred edges. */
async function crossFileEdgesMarked(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const names = graph.edges.map((e) => `${e.inferred ? "~" : ""}${nameById.get(e.source)} -> ${nameById.get(e.target)}`);
    await rm(dir, { recursive: true, force: true });
    return names.sort();
}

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

// ==== Gap 18: argument flow through an unresolved callee ====

/** `name -> fed` for every feed, with `~` prefixed when the feed was inferred. */
function feedsWithMarks(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                output.push(`${fed.inferred ? "~" : ""}${decl.name} -> ${fed.name}`);
            }
        }
    }
    return output.sort();
}

test("gap 18: an argument to an unknown method call reaches the assignment target", () => {
    // Was the whole bug: the receiver `s` got an edge and the argument `t` did not.
    expect(feedsWithMarks(`let s = "a"; const t = "b"; s = s.concat(t);`))
        .toContain("~t -> s");
});

test("gap 18: the receiver of that same call still feeds, and is not inferred", () => {
    expect(feedsWithMarks(`let s = "a"; const t = "b"; s = s.concat(t);`))
        .toContain("s -> s");
});

test("gap 18: an argument to an unknown plain call reaches the declared variable", () => {
    expect(feedsWithMarks(`const raw = "x"; const out = atob(raw);`))
        .toContain("~raw -> out");
});

test("gap 18: nesting does not lose the innermost argument", () => {
    // One unresolved call used to kill the entire argument subtree beneath it.
    expect(feedsWithMarks(`const m = "x"; const out = one(two(m));`))
        .toContain("~m -> out");
});

test("gap 18: a resolved parameter is proven even inside an unresolved call", () => {
    // `unknown(known(x))` — the inner arg->param hop is real regardless of the
    // outer call, so it must not inherit the enclosing inferred flag.
    const marks = feedsWithMarks(`function known(p) { return p } const x = 1; const out = unknown(known(x));`);
    expect(marks).toContain("x -> p");
    expect(marks).not.toContain("~x -> p");
});

test("gap 18: a call in statement position still feeds nothing", () => {
    // No enclosing target means there is nothing to pass through to — this is
    // the 46.7% bucket on Hono, and it must stay empty.
    expect(feedsWithMarks(`const z = 1; console.log(z);`)).toEqual([]);
});

test("gap 18: an ordinary initializer is never marked inferred", () => {
    expect(feedsWithMarks(`const a = 1; const b = a;`)).toEqual(["a -> b"]);
});

test("gap 18: a resolved call marks its argument proven, not inferred", () => {
    expect(feedsWithMarks(`function f(p) { return p } const z = 1; f(z);`)).toContain("z -> p");
});

test("gap 18: the inferred flag does not leak past the call that set it", () => {
    // `save`/restore discipline — gap 5's lesson applied to the new flag.
    const marks = feedsWithMarks(`const q = 1; const r = 2; const a = up(q); const b = r;`);
    expect(marks).toContain("~q -> a");
    expect(marks).toContain("r -> b");
    expect(marks).not.toContain("~r -> b");
});

// ==== Gap 19: a callee declared later in the file ====

// `CallExpression` looks its callee up off the scope stack *while* walking, so
// a function declared further down isn't there yet and its arguments never
// reach its parameters. Uses already survived this (gap 2) — `later -> out`
// existed — only the argument wiring was lost. 99 of hono's 381 arrow call
// sites, 115 of excalidraw's 717.

test("gap 19: an argument reaches a const arrow declared later", () => {
    expect(feedsWithMarks(`const z = 1; const out = later(z); const later = (p) => p;`))
        .toEqual(["later -> out", "z -> p"]);
});

test("gap 19: an argument reaches a function declaration that comes later", () => {
    expect(feedsWithMarks(`const z = 1; const out = later(z); function later(p) { return p }`))
        .toEqual(["later -> out", "z -> p"]);
});

test("gap 19: arguments map by position on a later callee", () => {
    expect(feedsWithMarks(`const a = 1; const b = 2; pair(a, b); function pair(x, y) {}`))
        .toEqual(["a -> x", "b -> y"]);
});

// Matches an earlier-declared callee: an argument with no parameter falls back
// to gap 18's pass-through rather than being dropped or misrouted.
test("gap 19: an extra argument to a later callee passes through, inferred", () => {
    expect(feedsWithMarks(`const a = 1; const b = 2; const out = one(a, b); function one(p) {}`))
        .toEqual(["a -> p", "one -> out", "~b -> out"]);
});

test("gap 19: a name that never resolves still passes through, inferred", () => {
    expect(feedsWithMarks(`const z = 1; const out = nowhere(z);`))
        .toEqual(["~z -> out"]);
});

test("gap 19: nested later callees chain through their parameters", () => {
    expect(feedsWithMarks(
        `const z = 1; const out = outer(inner(z)); function inner(q) { return q } function outer(p) { return p }`,
    )).toEqual(["inner -> p", "outer -> out", "z -> q"]);
});

// The inner call never resolves, so its argument passes through to whatever
// the outer call feeds — which itself was only a placeholder at the time. The
// pass-through has to follow the outer placeholder to the real parameter and
// keep the inferred mark on the way.
test("gap 19: an unknown call inside a later callee feeds its parameter, inferred", () => {
    expect(feedsWithMarks(`const z = 1; later(unknown(z)); function later(p) {}`))
        .toEqual(["~z -> p"]);
});

test("gap 19: a later callee inside an unknown call is still proven", () => {
    expect(feedsWithMarks(`const z = 1; const out = unknown(later(z)); function later(p) { return p }`))
        .toEqual(["z -> p", "~later -> out"]);
});

// The retry looks the callee up through the scopes that were visible at the
// call — a function tucked inside another function was never one of them.
test("gap 19: a later function in a scope the call can't see is not used", () => {
    expect(feedsWithMarks(`const z = 1; const out = h(z); function wrap() { function h(q) { return q } }`))
        .toEqual(["~z -> out"]);
});

// Member calls were left out of gap 19 while they matched by name alone. Since
// gap 1 restricted them to methods, a method declared further down is safe to
// wait for.
test("gap 19: a method call reaches a method declared later", () => {
    expect(feedsWithMarks(`const r = new R(); const z = 1; const out = r.later(z); class R { later(p) { return p } }`))
        .toContain("z -> p");
});

// Imports are hoisted, so one written below its call is still the callee. The
// deferred call has to hand over to gap 16's cross-file resolution.
test("gap 19: a call above its import still reaches the parameter", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function greet(name) { return name }`,
        "main.ts": `const who = "ada"; greet(who); import { greet } from "./util";`,
    })).toContain("who -> name");
});

// Gap 16 and gap 19 both use negative starts in the same file. If they shared
// ids, one call's argument would be rewritten onto the other's parameter.
test("gap 19: import placeholders and later-callee placeholders stay separate", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function greet(name) { return name }`,
        "main.ts": `import { greet } from "./util"; const a = 1; const b = 2; greet(a); later(b); function later(p) {}`,
    })).toEqual(["a -> name", "b -> p"]);
});

// ==== Gaps 1 + 8: call-site resolution ====

/** Like feedsWithMarks, but each end carries its declaration line, so two
 *  declarations with the same name can be told apart. */
function feedsByLine(lines: string[]): string[] {
    const ast = parse(lines.join("\n"), { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                output.push(`${fed.inferred ? "~" : ""}${decl.name}@${decl.line} -> ${fed.name}@${fed.line}`);
            }
        }
    }
    return output.sort();
}

// Gap 8 — a use resolved against the scopes as they stood when the walk reached
// it, so a declaration further down an inner scope never got to shadow. An
// inner `function` really is hoisted, so this call returns 2 and the graph said
// it called the outer foo. All three halves — the use, the argument, and the
// call's result — have to agree on the inner one.
test("gap 8: a later inner function shadows an outer one, for the call and its argument", () => {
    const edges = feedsByLine([
        "function foo(p) { return 1 }",   // 1
        "function f(z) {",                // 2
        "  const a = foo(z);",            // 3
        "  function foo(q) { return 2 }", // 4
        "}",
    ]);
    expect(edges).toContain("foo@4 -> a@3");
    expect(edges).toContain("z@2 -> q@4");
    expect(edges).not.toContain("foo@1 -> a@3");
    expect(edges).not.toContain("z@2 -> p@1");
});

test("gap 8: a later inner const shadows an outer one", () => {
    expect(feedsByLine([
        "const x = 1;",                   // 1
        "function f() {",                 // 2
        "  const y = x;",                 // 3
        "  const x = 2;",                 // 4
        "}",
    ])).toEqual(["x@4 -> y@3"]);
});

// The write target of an assignment was the last eager lookup. Left alone, the
// use of `x` would resolve to the inner one and the value would be written to
// the outer — the inconsistency gap 8 was filed to avoid.
test("gap 8: an assignment writes to the later inner declaration it names", () => {
    const edges = feedsByLine([
        "let x = 0;",                     // 1
        "function f() {",                 // 2
        "  x = foo();",                   // 3
        "  var x;",                       // 4
        "}",
        "function foo() { return 1 }",    // 6
    ]);
    expect(edges).toContain("foo@6 -> x@4");
    expect(edges).not.toContain("foo@6 -> x@1");
});

test("gap 8: with nothing shadowing, a use still reaches the outer declaration", () => {
    expect(feedsByLine([
        "const x = 1;",                   // 1
        "function f() { const y = x }",   // 2
    ])).toEqual(["x@1 -> y@2"]);
});

// Resolving against finished scopes exposed two declarations that were in the
// wrong scope all along. Found on Hono: `checkOptionalParameter(path)` read the
// `path` of the `for (const path of paths)` on the next line.
test("gap 8: a loop variable belongs to the loop, not the block around it", () => {
    const edges = feedsByLine([
        "function f(path) {",                     // 1
        "  const paths = g(path);",               // 2
        "  for (const path of paths) { h(path) }",// 3
        "}",
        "function g(p) { return p }",             // 5
        "function h(q) { return q }",             // 6
    ]);
    expect(edges).toContain("path@1 -> p@5");
    expect(edges).toContain("path@3 -> q@6");
    expect(edges).not.toContain("path@3 -> p@5");
});

test("gap 8: a catch parameter belongs to its clause", () => {
    const edges = feedsByLine([
        "const err = 1;",                         // 1
        "function f() {",                         // 2
        "  const a = err;",                       // 3
        "  try {} catch (err) { const b = err }", // 4
        "}",
    ]);
    expect(edges).toContain("err@1 -> a@3");
    expect(edges).toContain("err@4 -> b@4");
});

test("gap 8: a `var` loop variable is still visible after the loop", () => {
    expect(feedsByLine([
        "for (var i = 0; i < 3; i++) {}",         // 1
        "const last = i;",                        // 2
    ])).toContain("i@1 -> last@2");
});

// Gap 1 — member calls matched any declaration in scope with the property's
// name. Bun.file() bound to a local function called `file`, and `p` was said to
// reach its parameter.
test("gap 1: a call on an undeclared global is external, not a local function", () => {
    const edges = feedsWithMarks(`function file(n) { return n } const p = "x"; const out = Bun.file(p);`);
    expect(edges).not.toContain("p -> n");
    expect(edges).not.toContain("file -> out");
    expect(edges).toContain("~p -> out");
});

test("gap 1: any undeclared receiver is external", () => {
    expect(feedsWithMarks(`class R { score(p) { return p } } const z = 1; const out = window.score(z);`))
        .not.toContain("z -> p");
});

// Methods land in the scope around their class, which is what lets `r.score()`
// find them — and what let a bare `score()` find them too.
test("gap 1: a bare call never resolves to a method", () => {
    expect(feedsWithMarks(`class R { score(p) { return p } } const z = 1; const out = score(z);`))
        .not.toContain("z -> p");
});

test("gap 1: this.m() resolves to the enclosing class's method", () => {
    expect(feedsByLine([
        "class A { run(p) { return p } go(x) { return this.run(x) } }",  // 1
        "class B { run(q) { return q } }",                                 // 2
    ])).toContain("x@1 -> p@1");
});

test("gap 1: this.m() reaches a method declared later in the class", () => {
    expect(feedsWithMarks(`class A { go(x) { return this.later(x) } later(p) { return p } }`))
        .toContain("x -> p");
});

// `this` inside a plain function is not the class instance; inside an arrow it
// is. With two classes defining `run`, only the `this` rule could pick one.
test("gap 1: `this` in a nested function is not the class, in an arrow it is", () => {
    const plain = feedsWithMarks(
        `class A { run(p) { return p } go(x) { function inner() { return this.run(x) } } } class B { run(q) { return q } }`);
    expect(plain).not.toContain("x -> p");
    expect(plain).not.toContain("x -> q");
    const arrow = feedsWithMarks(
        `class A { run(p) { return p } go(x) { const inner = () => this.run(x) } } class B { run(q) { return q } }`);
    expect(arrow).toContain("x -> p");
});

test("gap 1: C.m() on a local class resolves to that class's method", () => {
    const edges = feedsWithMarks(
        `class C { static make(p) { return p } } class D { make(q) { return q } } const z = 1; const out = C.make(z);`);
    expect(edges).toContain("z -> p");
    expect(edges).not.toContain("z -> q");
});

// Without types there is no telling which class `r` holds, so two candidates
// means neither: a missing edge rather than a coin flip.
test("gap 1: two methods with the same name leave an unknown receiver unresolved", () => {
    const edges = feedsWithMarks(
        `class A { score(p) { return p } } class B { score(q) { return q } } const r = make(); const z = 1; const out = r.score(z);`);
    expect(edges).not.toContain("z -> p");
    expect(edges).not.toContain("z -> q");
    expect(edges).toContain("~z -> out");
});

// `xs.map(fn)` and `list.map(fn)` look identical without types. When a project
// method shares its name with a built-in one, an unknown receiver could be
// either, so it is left unresolved.
test("gap 1: a method sharing a built-in method's name needs a known receiver", () => {
    const edges = feedsWithMarks(`class List { map(f) { return f } } const xs = [1]; const fn = 1; const out = xs.map(fn);`);
    expect(edges).not.toContain("fn -> f");
    expect(feedsWithMarks(`class List { map(f) { return f } go(fn) { return this.map(fn) } }`))
        .toContain("fn -> f");
});

// ==== Gaps 21 + 22: re-export chains and tsconfig `paths` aliases ====

// Both gaps are cross-file and both fail as silence, so every test goes through
// `analyse` and most of them assert on `imports` as well as on edges: an
// unlinked import has to land in the right bucket, or the counter that is
// supposed to make missing edges visible goes blind again — which is exactly
// what gap 22 found it doing.
async function linkFixture(files: Record<string, string>) {
    const dir = await fixtureDir(files);
    const { graph, imports, unlinkedImports } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const edges = graph.edges.map((e) => `${nameById.get(e.source)} -> ${nameById.get(e.target)}`).sort();
    await rm(dir, { recursive: true, force: true });
    return { edges, imports, unlinkedImports };
}

// Gap 21 — a barrel has no declaration of the name it publishes, so the old
// one-hop lookup ("is `greet` declared in index.ts?") could never succeed.
// On excalidraw that was 2,459 of 5,892 value import specifiers.

const greetModule = `export function greet(name) { return name }`;
const greetCaller = (from: string, local = "greet") =>
    `import { ${local} } from "${from}"; const who = "ada"; const out = ${local}(who);`;

test("gap 21: an import through `export * from` reaches the declaration", async () => {
    const { edges, imports } = await linkFixture({
        "lib/greet.ts": greetModule,
        "lib/index.ts": `export * from "./greet";`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).toEqual(["greet -> out", "who -> name"]);
    expect(imports.linked).toBe(1);
    expect(imports.noDeclaration).toBe(0);
});

test("gap 21: an import through `export { x } from` reaches the declaration", async () => {
    const { edges } = await linkFixture({
        "lib/greet.ts": greetModule,
        "lib/index.ts": `export { greet } from "./greet";`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).toEqual(["greet -> out", "who -> name"]);
});

// The barrel publishes `hello`; the source module knows it as `greet`. Asking
// the next hop for `hello` would find nothing.
test("gap 21: a renaming re-export asks the source for its own name", async () => {
    const { edges } = await linkFixture({
        "lib/greet.ts": greetModule,
        "lib/index.ts": `export { greet as hello } from "./greet";`,
        "main.ts": greetCaller("./lib", "hello"),
    });
    expect(edges).toEqual(["greet -> out", "who -> name"]);
});

test("gap 21: import-then-export is followed like a re-export", async () => {
    const { edges } = await linkFixture({
        "lib/greet.ts": greetModule,
        "lib/index.ts": `import { greet } from "./greet"; export { greet };`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).toContain("who -> name");
});

test("gap 21: a chain of barrels is followed to the end", async () => {
    const { edges, imports } = await linkFixture({
        "lib/deep/greet.ts": greetModule,
        "lib/deep/index.ts": `export * from "./greet";`,
        "lib/index.ts": `export { greet } from "./deep";`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).toEqual(["greet -> out", "who -> name"]);
    expect(imports.linked).toBe(1);
});

// `export *` searches every star source in turn, so the name has to be found
// in the second one even though the first has nothing by that name.
test("gap 21: a name is searched for across every `export *` source", async () => {
    const { edges } = await linkFixture({
        "lib/other.ts": `export const unrelated = 1;`,
        "lib/greet.ts": greetModule,
        "lib/index.ts": `export * from "./other";\nexport * from "./greet";`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).toContain("who -> name");
});

test("gap 21: `export { default as X } from` reaches a named default export", async () => {
    const { edges } = await linkFixture({
        "lib/widget.ts": `export default function render(props) { return props }`,
        "lib/index.ts": `export { default as Widget } from "./widget";`,
        "main.ts": `import { Widget } from "./lib"; const p = 1; const out = Widget(p);`,
    });
    expect(edges).toEqual(["p -> props", "render -> out"]);
});

test("gap 21: a default import links to a differently named default export", async () => {
    const { edges } = await linkFixture({
        "widget.ts": `export default function render(props) { return props }`,
        "main.ts": `import foo from "./widget"; const p = 1; const out = foo(p);`,
    });
    expect(edges).toEqual(["p -> props", "render -> out"]);
});

// Two barrels that `export *` each other are ordinary in real projects. Without
// the visited set the walk recurses forever; with it, a name neither module has
// comes back as an honest miss.
test("gap 21: an `export *` cycle terminates and reports the miss", async () => {
    const { edges, imports, unlinkedImports } = await linkFixture({
        "a.ts": `export * from "./b";`,
        "b.ts": `export * from "./a";`,
        "main.ts": `import { ghost } from "./a"; const x = ghost;`,
    });
    expect(edges).toEqual([]);
    expect(imports.noDeclaration).toBe(1);
    expect(unlinkedImports).toBe(1);
});

// `export * as ns` republishes the module as one namespace object, not its
// names. Searching through it for `greet` would invent a link the source
// never offered.
test("gap 21: `export * as ns` is not searched for arbitrary names", async () => {
    const { edges, imports } = await linkFixture({
        "lib/greet.ts": greetModule,
        "lib/index.ts": `export * as tools from "./greet";`,
        "main.ts": greetCaller("./lib"),
    });
    expect(edges).not.toContain("who -> name");
    expect(imports.noDeclaration).toBe(1);
});

// The case the old counter scored as a success: the file resolved, so
// `!resolvedSource` never fired. It is a different failure from a missing
// file, and it has to be counted as one.
test("gap 21: a resolved file without the name counts as noDeclaration, not noFile", async () => {
    const { imports, unlinkedImports } = await linkFixture({
        "lib/index.ts": `export const other = 1;`,
        "main.ts": `import { missing } from "./lib"; const x = missing;`,
    });
    expect(imports.noDeclaration).toBe(1);
    expect(imports.noFile).toBe(0);
    expect(unlinkedImports).toBe(1);
});

test("gap 21: type-only and namespace imports are excluded rather than failed", async () => {
    const { imports, unlinkedImports } = await linkFixture({
        "lib.ts": `export type T = number; export const v = 1;`,
        "main.ts": `import type { T } from "./lib"; import * as ns from "./lib"; const x = ns;`,
    });
    expect(imports.typeOnly).toBe(1);
    expect(imports.namespace).toBe(1);
    expect(unlinkedImports).toBe(0);
});

// Gap 22 — a tsconfig `paths` alias doesn't start with ".", so it was read as a
// package, skipped, and not even counted as unlinked. 1,209 of excalidraw's
// ~3,700 in-project imports were `@excalidraw/*`.

// The matcher is pure, so its rules are pinned without a fixture.
test("gap 22: an exact alias pattern expands against baseUrl", () => {
    expect(aliasCandidates("@pkg", { baseUrl: "/p", paths: { "@pkg": ["./pkg/index.ts"] } }))
        .toEqual(["/p/pkg/index.ts"]);
});

test("gap 22: a wildcard alias substitutes the matched segment", () => {
    expect(aliasCandidates("@app/util/x", { baseUrl: "/p", paths: { "@app/*": ["src/*"] } }))
        .toEqual(["/p/src/util/x"]);
});

test("gap 22: the longest matching prefix wins", () => {
    const config = { baseUrl: "/p", paths: { "@/*": ["src/*"], "@/core/*": ["core/*"] } };
    expect(aliasCandidates("@/core/thing", config)).toEqual(["/p/core/thing"]);
    expect(aliasCandidates("@/other", config)).toEqual(["/p/src/other"]);
});

test("gap 22: an exact match beats a wildcard that also matches", () => {
    const config = { baseUrl: "/p", paths: { "@pkg/*": ["wild/*"], "@pkg/main": ["exact.ts"] } };
    expect(aliasCandidates("@pkg/main", config)).toEqual(["/p/exact.ts"]);
});

test("gap 22: a fallback list keeps the config's order", () => {
    expect(aliasCandidates("@x/a", { baseUrl: "/p", paths: { "@x/*": ["one/*", "two/*"] } }))
        .toEqual(["/p/one/a", "/p/two/a"]);
});

test("gap 22: a specifier no pattern matches has no candidates", () => {
    expect(aliasCandidates("zod", { baseUrl: "/p", paths: { "@app/*": ["src/*"] } })).toEqual([]);
});

test("gap 22: tsconfig comments and trailing commas parse", () => {
    expect(parseJsonc(`{ // c\n "a": "http://x", /* b */ "b": [1, 2,], }`))
        .toEqual({ a: "http://x", b: [1, 2] });
});

// End to end. The pairing NOTES calls out: an alias that lands on a barrel only
// pays off when gap 21 then follows the barrel.
test("gap 22: an alias onto a barrel links through to the declaration", async () => {
    const { edges, imports } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@pkg": ["./pkg/src/index.ts"] } } }`,
        "pkg/src/greet.ts": greetModule,
        "pkg/src/index.ts": `export * from "./greet";`,
        "app/main.ts": greetCaller("@pkg"),
    });
    expect(edges).toEqual(["greet -> out", "who -> name"]);
    expect(imports.linked).toBe(1);
    expect(imports.external).toBe(0);
});

test("gap 22: a wildcard alias resolves extensionless and directory targets", async () => {
    const { edges } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] } } }`,
        "src/greet.ts": greetModule,
        "src/util/index.ts": `export const sep = "/";`,
        "main.ts": `${greetCaller("@app/greet")}\nimport { sep } from "@app/util"; const s = sep;`,
    });
    expect(edges).toEqual(["greet -> out", "sep -> s", "who -> name"]);
});

// Legal since TS 4.1: targets are then relative to the tsconfig itself.
test("gap 22: paths without baseUrl resolve relative to the tsconfig", async () => {
    const { edges } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "paths": { "@g": ["./lib/greet.ts"] } } }`,
        "lib/greet.ts": greetModule,
        "main.ts": greetCaller("@g"),
    });
    expect(edges).toContain("who -> name");
});

// The base is pinned to the file that declares it, not to the child config.
test("gap 22: paths inherited through `extends` resolve against the parent", async () => {
    const { edges } = await linkFixture({
        "config/tsconfig.json": `{ "compilerOptions": { "baseUrl": "..", "paths": { "@g": ["lib/greet.ts"] } } }`,
        "tsconfig.json": `{ "extends": "./config/tsconfig.json" }`,
        "lib/greet.ts": greetModule,
        "main.ts": greetCaller("@g"),
    });
    expect(edges).toContain("who -> name");
});

// `extends` names a file. Resolving it to its directory and searching that for
// tsconfig.json threw the name away, so `tsconfig.base.json` — the usual
// monorepo spelling — was never read and its aliases fell back to `external`:
// the same silence gap 22 exists to remove.
test("gap 22: `extends` to a config not named tsconfig.json is read", async () => {
    const { edges, imports } = await linkFixture({
        "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@g": ["lib/greet.ts"] } } }`,
        "tsconfig.json": `{ "extends": "./tsconfig.base.json" }`,
        "lib/greet.ts": greetModule,
        "main.ts": greetCaller("@g"),
    });
    expect(edges).toContain("who -> name");
    expect(imports.external).toBe(0);
});

test("gap 22: an extensionless `extends` finds the .json file", async () => {
    const { edges } = await linkFixture({
        "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@g": ["lib/greet.ts"] } } }`,
        "tsconfig.json": `{ "extends": "./tsconfig.base" }`,
        "lib/greet.ts": greetModule,
        "main.ts": greetCaller("@g"),
    });
    expect(edges).toContain("who -> name");
});

test("gap 22: an `extends` cycle terminates and keeps the child's own paths", async () => {
    const { edges } = await linkFixture({
        "tsconfig.base.json": `{ "extends": "./tsconfig.json" }`,
        "tsconfig.json": `{ "extends": "./tsconfig.base.json", "compilerOptions": { "baseUrl": ".", "paths": { "@g": ["lib/greet.ts"] } } }`,
        "lib/greet.ts": greetModule,
        "main.ts": greetCaller("@g"),
    });
    expect(edges).toContain("who -> name");
});

test("gap 22: the first fallback target that exists is the one used", async () => {
    const { edges, imports } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@x/*": ["missing/*", "real/*"] } } }`,
        "real/greet.ts": greetModule,
        "main.ts": greetCaller("@x/greet"),
    });
    expect(edges).toContain("who -> name");
    expect(imports.noFile).toBe(0);
});

// The half NOTES calls worse than the missing edges: an alias that matched but
// points at nothing is an in-project failure, and it has to be counted as one
// rather than waved through as a dependency.
test("gap 22: an alias with no real target counts as unlinked, not external", async () => {
    const { imports, unlinkedImports } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"] } } }`,
        "main.ts": `import { gone } from "@app/gone"; import { z } from "zod"; const x = gone; const y = z;`,
    });
    expect(imports.noFile).toBe(1);
    expect(imports.external).toBe(1);
    expect(unlinkedImports).toBe(1);
});

test("gap 22: a malformed tsconfig means no aliases, not a crash", async () => {
    const { edges, imports } = await linkFixture({
        "tsconfig.json": `{ "compilerOptions": { "paths": `,
        "lib.ts": greetModule,
        "main.ts": `${greetCaller("./lib")}\nimport { z } from "@pkg";`,
    });
    expect(edges).toContain("who -> name");
    expect(imports.external).toBe(1);
});

 // ==== Untested gaps ====

// No `.todo` left: every gap that collectVariables can express now has a test.
// The two that remain open aren't testable from here.
//
// Gap 7 (imports assume `.ts`) is cross-file — see the note above.
//
// Gap 8 has its tests now — see "Gaps 1 + 8" above.

// ==== Review fixes on gaps 1 & 8 ====

// Each overload signature is a MethodDefinition of its own. Declaring them as
// methods made every overloaded method look like two, and two means unresolved.
test("review: an overloaded method still resolves through this.m()", () => {
    expect(feedsWithMarks(`class A { m(a: string): void; m(b: any) { return b } run(x) { return this.m(x) } }`))
        .toContain("x -> b");
});

test("review: an overload signature adds no binding and no uses", () => {
    const counts = useCounts(`const a = 1; class A { m(a: string): void; m(b: any) { return b } }`);
    expect(counts.a).toBe(0);
});

// The flag that marks the next function as a method must not outlive a member
// whose value is a signature with no body. The function sits inside an array:
// a field whose value *is* a function is a method since gap 25, so only a
// leaked flag could make this one a method.
test("review: a function after an overload signature is not a method", () => {
    const edges = feedsWithMarks(
        `class A { run(p) { return p } go(a: string): void; x = [function () { return this.run(z) }] } class B { run(q) { return q } } const z = 1;`);
    expect(edges).not.toContain("z -> p");
});

test("review: an inherited this.m() does not resolve to an unrelated class", () => {
    expect(feedsWithMarks(`class B extends Base { go(x) { this.render(x) } } class C { render(y) {} }`))
        .not.toContain("x -> y");
});

test("review: this.m() follows `extends` to a local superclass", () => {
    const edges = feedsWithMarks(
        `class Base { render(y) {} } class B extends Base { go(x) { this.render(x) } } class C { render(w) {} }`);
    expect(edges).toContain("x -> y");
    expect(edges).not.toContain("x -> w");
});

test("review: a declaration in a switch case is scoped to the switch", () => {
    expect(feedsByLine([
        "const path = 1;",                               // 1
        "function f(k) { const a = path;",               // 2
        "  switch (k) { case 1: const path = 2; } }",    // 3
    ])).toContain("path@1 -> a@2");
});

test("review: a declaration in a static block is scoped to the block", () => {
    expect(feedsByLine([
        "const path = 1;",                                      // 1
        "function f() { const a = path;",                       // 2
        "  class K { static { const path = 2; } } }",           // 3
    ])).toContain("path@1 -> a@2");
});

test("review: a named function expression's name is not visible outside it", () => {
    const l = lookups(`const h = function process(x) {}; process.exit(1);`);
    expect(l.resolved).toBe(0);
    expect(useCounts(`const g = function fact(n) { return fact(n) }`).fact).toBe(1);
});

test("review: this.m() in a plain function keeps the built-in method guard", () => {
    expect(feedsWithMarks(`class Q { push(v) {} } const item = 1; [1].forEach(function () { this.push(item) });`))
        .not.toContain("item -> v");
});

test("review: a destructured catch parameter's default is a use", () => {
    expect(useCounts(`const fallback = 1; try {} catch ({ message = fallback }) {}`).fallback).toBe(1);
});

test("review: a call on an undeclared receiver is unresolved, not external", () => {
    expect(lookups(`undeclaredTypo.m();`).external).toBe(0);
});

test("review: a call on a package import is external, not unresolved", () => {
    const l = lookups(`import fs from "fs"; import * as ts from "typescript"; fs.readFileSync("x"); ts.createProgram();`);
    expect(l.unresolved).toBe(0);
});

test("review: an import never links to a class method of the same name", async () => {
    const { edges } = await linkFixture({
        "a.ts": `class P { parse(q) { return q } } export function parse(x) { return x }`,
        "b.ts": `import { parse } from "./a"; const z = 1; const out = parse(z);`,
    });
    expect(edges).toContain("z -> x");
    expect(edges).not.toContain("z -> q");
});

// ==== Gap 20: instance fields ====
//
// `this.x = y` used to produce no edge, and neither did a read of `this.x`, so
// a value stored on an object went nowhere. A field is now one node per class
// and name, and exists only once something declares or writes it.

/** Every field node as `name@line`, sorted. */
function fieldsOf(lines: string[]): string[] {
    const ast = parse(lines.join("\n"), { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    return results.declarations.filter((d) => d.kind === "field").map((d) => `${d.name}@${d.line}`).sort();
}

test("gap 20: a constructor write reaches a read in another method", () => {
    const edges = feedsByLine([
        "class C {",                               // 1
        "  constructor(v) { this.f = v }",         // 2
        "  get() { const r = this.f; return r }",  // 3
        "}",
    ]);
    expect(edges).toContain("v@2 -> f@2");
    expect(edges).toContain("f@2 -> r@3");
});

test("gap 20: a returned field is one of the method's returns", () => {
    const ast = parse("class C { constructor(v) { this.f = v } get() { return this.f } }", { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const get = results.declarations.find((d) => d.name === "get")!;
    expect(get.returns?.map((r) => r.name)).toEqual(["f"]);
});

test("gap 20: a class property's initialiser feeds the field", () => {
    const edges = feedsByLine([
        "const k = 1;",                            // 1
        "class C {",                               // 2
        "  f = k;",                                // 3
        "  m() { const r = this.f }",              // 4
        "}",
    ]);
    expect(edges).toContain("k@1 -> f@3");
    expect(edges).toContain("f@3 -> r@4");
});

test("gap 20: a class property's key is not a read of a variable with its name", () => {
    const edges = feedsByLine(["const x = 1;", "class C { x = 2; m() { const r = this.x } }"]);
    expect(edges).toEqual(["x@2 -> r@2"]);
});

test("gap 20: a parameter property feeds its field and keeps its parameter position", () => {
    const ast = parse("class C { constructor(private p, q) {} m() { const r = this.p } }", { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const ctor = results.declarations.find((d) => d.name === "constructor")!;
    expect(ctor.params?.map((p) => p.name)).toEqual(["p", "q"]);
    expect(feedsWithMarks("class C { constructor(private p, q) {} m() { const r = this.p } }"))
        .toEqual(["p -> p", "p -> r"]);
});

// Two classes with a field of the same name are two fields. Matching `obj.x`
// by name alone would be gap 1's collision problem all over again.
test("gap 20: same-named fields in two classes stay separate", () => {
    const edges = feedsByLine([
        "class A { constructor(a) { this.f = a } ga() { const ra = this.f } }",   // 1
        "class B { constructor(b) { this.f = b } gb() { const rb = this.f } }",   // 2
    ]);
    expect(edges).toContain("f@1 -> ra@1");
    expect(edges).toContain("f@2 -> rb@2");
    expect(edges).not.toContain("f@1 -> rb@2");
    expect(edges).not.toContain("f@2 -> ra@1");
});

test("gap 20: a subclass reads the field its superclass writes, declared later or not", () => {
    const lines = [
        "class B extends A { m() { const r = this.f } }",   // 1
        "class A { constructor(v) { this.f = v } }",        // 2
    ];
    expect(feedsByLine(lines)).toContain("f@2 -> r@1");
    expect(fieldsOf(lines)).toEqual(["f@2"]);
});

test("gap 20: a subclass writing an inherited field writes the superclass's", () => {
    const lines = [
        "class A { f = 0; m() { const r = this.f } }",       // 1
        "class B extends A { set(v) { this.f = v } }",       // 2
    ];
    expect(feedsByLine(lines)).toContain("v@2 -> f@1");
    expect(fieldsOf(lines)).toEqual(["f@1"]);
});

// A read alone makes no field: `this.render` is a method, and a name no class
// here writes may come from a superclass in another file. Inventing a node
// would join reads that have nothing to do with each other.
test("gap 20: a read with no write or declaration makes no field", () => {
    expect(fieldsOf(["class C { m() { const r = this.render } render() {} }"])).toEqual([]);
});

test("gap 20: `this` inside a plain function is not the class", () => {
    const lines = ["class C { constructor(v) { this.f = v } m() { function g() { const r = this.f } } }"];
    expect(feedsByLine(lines)).not.toContain("f@1 -> r@1");
});

test("gap 20: an arrow keeps the class's `this`", () => {
    const lines = ["class C { constructor(v) { this.f = v } m() { const g = () => { const r = this.f } } }"];
    expect(feedsByLine(lines)).toContain("f@1 -> r@1");
});

test("gap 20: a private field is not the public field of the same name", () => {
    const lines = ["class C { #f = 1; constructor(v) { this.f = v } m() { const r = this.#f } }"];
    expect(fieldsOf(lines)).toEqual(["#f@1", "f@1"]);
    expect(feedsByLine(lines)).toContain("#f@1 -> r@1");
});

test("gap 20: a static property is not an instance field", () => {
    expect(fieldsOf(["class C { static f = 1 }"])).toEqual([]);
});

// Hono's `Factory` has a `createMiddleware` field next to an exported function
// of the same name. Fields share the declarations list, and the export lookup
// took the first match — every import of `createMiddleware` linked to the field.
test("gap 20: an import links to the exported function, not a same-named field", async () => {
    expect(await crossFileEdges({
        "f.ts": `export class F { make = () => 1 }\nexport const make = (v) => v;`,
        "main.ts": `import { make } from "./f"; const x = 1; const y = make(x);`,
    })).toEqual(["make -> y", "x -> v"]);
});

// ==== Gap 20, continued: `new C(x)` and `super(x)` reach the constructor ====
//
// `new` used to be walked as a plain expression: every argument flowed straight
// into the new object, proven, and never reached the constructor's parameters.
// So a field's constructor write was unreachable from the call site, and every
// argument looked like a source of everything read back from the object.

test("gap 20: `new C(x)` reaches the constructor's parameter, not the new object", () => {
    const edges = feedsWithMarks(`const a = 1; class P { constructor(px) {} } const p = new P(a);`);
    expect(edges).toContain("a -> px");
    expect(edges).not.toContain("a -> p");
    expect(edges).not.toContain("~a -> p");
    expect(edges).toContain("P -> p");
});

test("gap 20: `new` maps arguments by position", () => {
    expect(feedsWithMarks(`const a = 1; const b = 2; class P { constructor(px, py) {} } new P(a, b);`))
        .toEqual(["a -> px", "b -> py"]);
});

test("gap 20: `new` reaches a class declared later in the file", () => {
    expect(feedsWithMarks(`const a = 1; const p = new P(a); class P { constructor(px) {} }`))
        .toContain("a -> px");
});

test("gap 20: a class with no constructor hands `new`'s arguments to its superclass's", () => {
    expect(feedsWithMarks(`const a = 1; class B { constructor(bq) {} } class K extends B {} new K(a);`))
        .toContain("a -> bq");
});

test("gap 20: `super(x)` reaches the superclass's constructor", () => {
    expect(feedsWithMarks(`class B { constructor(bq) {} } class K extends B { constructor(kz) { super(kz) } }`))
        .toContain("kz -> bq");
});

test("gap 20: `new` on a class expression reaches its constructor", () => {
    expect(feedsWithMarks(`const a = 1; const C = class { constructor(cq) {} }; new C(a);`))
        .toContain("a -> cq");
});

// No constructor to find: the arguments pass through to the new object, as an
// unknown call's do — but assumed, so inferred. They used to be proven.
test("gap 20: `new` on a built-in passes through, inferred", () => {
    expect(feedsWithMarks(`const a = 1; const d = new Date(a);`)).toEqual(["~a -> d"]);
});

test("gap 20: `new` on a member expression passes through, inferred", () => {
    expect(feedsWithMarks(`const a = 1; const ns = {}; const d = new ns.C(a);`)).toContain("~a -> d");
});

test("gap 20: a class with neither constructor nor local superclass passes through, inferred", () => {
    expect(feedsWithMarks(`const a = 1; class E {} const e = new E(a);`)).toContain("~a -> e");
});

test("gap 20: `new` on an imported class reaches its constructor in the other file", async () => {
    expect(await crossFileEdges({
        "p.ts": `export class P { constructor(px) {} }`,
        "main.ts": `import { P } from "./p"; const a = 1; const p = new P(a);`,
    })).toEqual(["P -> p", "a -> px"]);
});

// ==== Gap 25: class-field functions and static methods of imported classes ====

// `post = (data) => …` is how a lot of real code writes methods (Outline's
// ApiClient, MobX stores, React class components). It was declared as a data
// field, so `this.post(x)` found no method called `post` and the argument
// passed through, inferred, to whatever the call was assigned to.
test("gap 25: this.m() reaches a class-field arrow function's parameter", () => {
    const edges = feedsWithMarks(`class A { run = (p) => p; go(x) { const out = this.run(x); return out } }`);
    expect(edges).toContain("x -> p");
    expect(edges).not.toContain("~x -> out");
});

test("gap 25: a class-field arrow function's result flows to the call's target", () => {
    expect(feedsWithMarks(`class A { run = (p) => { return p }; go(x) { const out = this.run(x); return out } }`))
        .toContain("run -> out");
});

test("gap 25: C.m() reaches a static class-field arrow function", () => {
    const edges = feedsWithMarks(`class C { static make = (p) => p } const z = 1; const out = C.make(z);`);
    expect(edges).toContain("z -> p");
    expect(edges).toContain("make -> out");
});

// A `function` in a field gets the instance as `this` when called as a method,
// the same as a method written `run(p) {}`.
test("gap 25: `this` inside a class-field function expression is the class", () => {
    expect(feedsWithMarks(`class A { run = function (p) { return this.k(p) }; k(q) { return q } }`))
        .toContain("p -> q");
});

// A field holding a value, not a function, stays a field.
test("gap 25: a class field holding a value is still a field, not a method", () => {
    const edges = feedsWithMarks(`class A { limit = 5; go(x) { const out = this.limit; return out } }`);
    expect(edges).toContain("limit -> out");
});

// Outline's auth middleware: `ApiKey.findByToken(token)` with ApiKey imported.
// Static methods resolved only on a class in the same file; an imported class
// left the call unresolved, so the token never reached `input`.
test("gap 25: a static method on an imported class reaches its parameter", async () => {
    const edges = await crossFileEdges({
        "key.ts": `export class ApiKey { static findByToken(input) { return input } }`,
        "main.ts": `import { ApiKey } from "./key"; const token = "t"; const apiKey = ApiKey.findByToken(token);`,
    });
    expect(edges).toContain("token -> input");
    expect(edges).toContain("findByToken -> apiKey");
    expect(edges).not.toContain("token -> apiKey");
});

test("gap 25: a static class-field function on an imported class reaches its parameter", async () => {
    expect(await crossFileEdges({
        "key.ts": `export class ApiKey { static match = (text) => text }`,
        "main.ts": `import { ApiKey } from "./key"; const token = "t"; const ok = ApiKey.match(token);`,
    })).toContain("token -> text");
});

test("gap 25: a default-exported class's static method resolves across files", async () => {
    expect(await crossFileEdges({
        "key.ts": `export default class ApiKey { static findByToken(input) { return input } }`,
        "main.ts": `import ApiKey from "./key"; const token = "t"; const apiKey = ApiKey.findByToken(token);`,
    })).toContain("token -> input");
});

test("gap 25: arguments to an imported class's static method map by position", async () => {
    expect(await crossFileEdges({
        "u.ts": `export class U { static pair(a, b) { return a } }`,
        "main.ts": `import { U } from "./u"; const x = 1; const y = 2; const out = U.pair(x, y);`,
    })).toEqual(expect.arrayContaining(["x -> a", "y -> b"]));
});

// The imported class has no such method (or it is inherited from a class in a
// third file): no parameter to feed, so the argument passes through, inferred,
// exactly as it did before — a missing edge, never a wrong one.
test("gap 25: an imported class without the method falls back to inferred pass-through", async () => {
    const dir = await fixtureDir({
        "key.ts": `export class ApiKey { static other(q) { return q } }`,
        "main.ts": `import { ApiKey } from "./key"; const token = "t"; const apiKey = ApiKey.findByToken(token);`,
    });
    const { graph } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const marked = graph.edges.map((e) => `${e.inferred ? "~" : ""}${nameById.get(e.source)} -> ${nameById.get(e.target)}`);
    await rm(dir, { recursive: true, force: true });
    expect(marked).toContain("~token -> apiKey");
    expect(marked).not.toContain("token -> q");
});

// Hono's Context: `newResponse = (...args) => this.#newResponse(...args)` beside a
// private `#newResponse(data)`. `#m` and `m` are different members, but a private
// method's name was stored without its `#`, so once the field became a method
// too the class had two `newResponse`s and `this.#newResponse(x)` resolved to
// neither. Fields already kept the `#`; methods and their calls now do as well.
test("gap 25: a private method and a public field function of the same name stay apart", () => {
    const edges = feedsWithMarks(
        `class C { #make(data) { return data } make = (args) => this.#make(args); go(x) { return this.make(x) } }`);
    expect(edges).toContain("args -> data");
    expect(edges).toContain("x -> args");
});

test("gap 25: this.#m() reaches the private method, not a public one of the same name", () => {
    const edges = feedsWithMarks(`class C { #m(p) { return p } m(q) { return q } go(x) { return this.#m(x) } }`);
    expect(edges).toContain("x -> p");
    expect(edges).not.toContain("x -> q");
});

// Hono's `this.newResponse(null, status)` with `newResponse = (...args) => …`.
// Arguments at or past a rest parameter's position all land in it; there was
// no parameter at index 1, so `status` passed through, inferred.
test("gap 25: arguments past a rest parameter land in it", () => {
    const edges = feedsWithMarks(`function f(a, ...rest) { return rest } const x = 1; const y = 2; const z = 3; f(x, y, z);`);
    expect(edges).toEqual(expect.arrayContaining(["x -> a", "y -> rest", "z -> rest"]));
});

test("gap 25: an argument to an imported function's rest parameter lands in it", async () => {
    expect(await crossFileEdges({
        "util.ts": `export function log(level, ...parts) { return parts }`,
        "main.ts": `import { log } from "./util"; const a = 1; const b = 2; const c = 3; log(a, b, c);`,
    })).toEqual(expect.arrayContaining(["a -> level", "b -> parts", "c -> parts"]));
});

// Outline's `ref: this.handleContentRef` passes a method, not its result. Reading
// `this.m` without calling it is a use of the method, as reading `run` is a use
// of a plain function — it was a use of the field while the field was one.
test("gap 25: reading this.m without calling it is a use of the method", () => {
    expect(feedsWithMarks(`class A { handle = (e) => e; go() { const props = { ref: this.handle }; return props } }`))
        .toContain("handle -> props");
    expect(feedsWithMarks(`class A { handle(e) { return e } go() { const cb = this.handle; return cb } }`))
        .toContain("handle -> cb");
});

// ==== Gap 20, continued: writes through a field, and typed receivers ====

// `this.items.push(x)` changes what the field holds. It used to reach nothing:
// the call was an unknown method, and the statement had no target to fall back
// to. Outline's ApiClient queues every batched request this way.
test("gap 20: pushing into a field's array feeds the field", () => {
    expect(feedsWithMarks(`class Q { items = []; add(x) { this.items.push(x) } }`)).toContain("x -> items");
});

test("gap 20: a write through a non-null field feeds the field", () => {
    expect(feedsWithMarks(`class Q { queue?: any[]; add(x) { this.queue!.push(x) } }`)).toContain("x -> queue");
});

test("gap 20: Map.set and Set.add on a field feed the field", () => {
    const edges = feedsWithMarks(`class C { cache = new Map(); seen = new Set(); put(k, v) { this.cache.set(k, v); this.seen.add(k) } }`);
    expect(edges).toEqual(expect.arrayContaining(["v -> cache", "k -> cache", "k -> seen"]));
});

// Hono's HonoRequest: `(this.#validatedData ??= {})[target] = data`, read back
// by `return this.#validatedData?.[target]`.
test("gap 20: an indexed write into a field feeds the field", () => {
    expect(feedsWithMarks(`class R { #data = {}; put(k, v) { this.#data[k] = v } }`)).toContain("v -> #data");
});

test("gap 20: a write through a logical assignment to a field feeds the field", () => {
    const edges = feedsWithMarks(`class R { #data; put(k, v) { (this.#data ??= {})[k] = v } get(k) { const out = this.#data?.[k]; return out } }`);
    expect(edges).toContain("v -> #data");
    expect(edges).toContain("#data -> out");
});

test("gap 20: a property write into a field's object feeds the field", () => {
    expect(feedsWithMarks(`class S { opts = {}; mode(v) { this.opts.mode = v } }`)).toContain("v -> opts");
});

// A read alone makes no field (gap 20's rule), and neither does a write through
// one: `this.unknown` may be a getter or a field of a class in another file.
test("gap 20: a write through an undeclared, unwritten field invents no field", () => {
    const edges = feedsWithMarks(`class T { go(v) { this.unknown.push(v); this.other[1] = v } }`);
    expect(edges.filter((e) => e.includes("unknown") || e.includes("other"))).toEqual([]);
});

// With no field to feed, a storing call is an unknown call again: its argument
// passes through to the call's target, inferred, exactly as before.
test("gap 20: a storing call on a missing field still passes through, inferred", () => {
    expect(feedsWithMarks(`class T { go(v) { const n = this.unknown.push(v); return n } }`)).toContain("~v -> n");
});

// Typed receivers: `obj.x` and `obj.m()` resolve on the class `obj` holds, when
// the code says which class that is — `new C()`, or a type annotation naming a
// class. Anything else (an interface, a type alias, no annotation) stays
// unresolved, as every receiver but `this` was before.
test("gap 20: a field read through an annotated parameter reaches the field", () => {
    expect(feedsWithMarks(`class Share { id: string } function f(share: Share) { const x = share.id; return x }`))
        .toContain("id -> x");
});

test("gap 20: a field read through a variable holding `new C()` reaches the field", () => {
    expect(feedsWithMarks(`class C { v = 1 } const c = new C(); const out = c.v;`)).toContain("v -> out");
});

test("gap 20: a write to an annotated receiver's field feeds the field", () => {
    expect(feedsWithMarks(`class Ctx { error: Error | undefined } function compose(context: Ctx, err) { context.error = err }`))
        .toContain("err -> error");
});

test("gap 20: a method call on an annotated receiver picks that class's method", () => {
    const edges = feedsWithMarks(
        `class A { run(p) { return p } } class B { run(q) { return q } } function f(a: A, x) { return a.run(x) }`);
    expect(edges).toContain("x -> p");
    expect(edges).not.toContain("x -> q");
});

test("gap 20: `T | undefined` and a non-null receiver still name the class", () => {
    const edges = feedsWithMarks(
        `class A { run(p) { return p } } class B { run(q) { return q } } function f(a: A | undefined, x) { return a!.run(x) }`);
    expect(edges).toContain("x -> p");
});

// Hono's Context: `get req(): HonoRequest` over `#req: HonoRequest | undefined`.
test("gap 20: a receiver typed by a field's or a getter's annotation resolves", () => {
    const viaField = feedsWithMarks(
        `class Req { add(d) { return d } } class Other { add(e) { return e } } class Ctx { r: Req; go(x) { this.r.add(x) } }`);
    expect(viaField).toContain("x -> d");
    expect(viaField).not.toContain("x -> e");
    const viaGetter = feedsWithMarks(
        `class Req { add(d) { return d } } class Other { add(e) { return e } } class Ctx { #req: Req | undefined; get req(): Req { return this.#req! } go(x) { this.req.add(x) } }`);
    expect(viaGetter).toContain("x -> d");
    expect(viaGetter).not.toContain("x -> e");
});

test("gap 20: a field of a field's class resolves through the chain", () => {
    expect(feedsWithMarks(`class Inner { v = 1 } class Outer { inner = new Inner(); go() { const out = this.inner.v; return out } }`))
        .toContain("v -> out");
});

// Only a class tells which members exist. An interface or alias names none, so
// two candidate methods leave the call unresolved, as before.
test("gap 20: an interface-typed receiver resolves nothing", () => {
    const edges = feedsWithMarks(
        `interface I { run(p): any } class A { run(p) { return p } } class B { run(q) { return q } } function f(i: I, x) { return i.run(x) }`);
    expect(edges).not.toContain("x -> p");
    expect(edges).not.toContain("x -> q");
});

// A typed receiver's field that the class neither declares nor writes is not
// invented — the same rule as `this.x`.
test("gap 20: a write to an undeclared field of a typed receiver invents nothing", () => {
    const edges = feedsWithMarks(`class C { a = 1 } function f(c: C, v) { c.missing = v }`);
    expect(edges.filter((e) => e.includes("missing"))).toEqual([]);
});

// Hono's trie router: `const child = (curNode.#children[key] ||= new Node())`.
// The write feeds the field, and the assignment's value still goes where the
// expression around it goes — gap 5's rule, kept for writes into fields.
test("gap 20: a write into a field still feeds the expression's own target", () => {
    const viaTyped = feedsWithMarks(
        `class Node { #children = {}; go(curNode: Node, key) { const child = (curNode.#children[key] ||= new Node()); return child } }`);
    expect(viaTyped).toEqual(expect.arrayContaining(["Node -> #children", "Node -> child"]));
    const viaThis = feedsWithMarks(`class R { #data = {}; put(k, v) { const out = (this.#data[k] = v); return out } }`);
    expect(viaThis).toEqual(expect.arrayContaining(["v -> #data", "v -> out"]));
});

// `clone.errorHandler = this.errorHandler` with `clone` a `new Hono()`: the
// same field on both sides. A field feeding itself says nothing.
test("gap 20: copying a field between instances of one class draws no self-edge", async () => {
    const dir = await fixtureDir({
        "a.ts": `class H { handler = 1; copy() { const clone = new H(); clone.handler = this.handler; return clone } }`,
    });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    expect(graph.edges.filter((e) => e.source === e.target)).toEqual([]);
});

// ==== Gap 20, across files: receivers whose class is imported ====

// Outline annotates with imported classes everywhere: `share: Share`, with
// Share in "@server/models". The class and its members live in the other file.
test("gap 20: a field and a method of an imported class resolve through an annotation", async () => {
    const edges = await crossFileEdges({
        "models.ts": `export class Share { id: string; save(opts) { return opts } }`,
        "main.ts": `import { Share } from "./models"; function f(share: Share, o) { const x = share.id; share.save(o); return x }`,
    });
    expect(edges).toEqual(expect.arrayContaining(["id -> x", "o -> opts"]));
});

test("gap 20: a type-only import of a class types a receiver too", async () => {
    expect(await crossFileEdges({
        "models.ts": `export class Share { id: string }`,
        "main.ts": `import type { Share } from "./models"; function f(share: Share) { const x = share.id; return x }`,
    })).toContain("id -> x");
});

test("gap 20: a write to an imported class's field feeds it", async () => {
    const edges = await crossFileEdges({
        "models.ts": `export class Share { id: string; tags: string[] = [] }`,
        "main.ts": `import { Share } from "./models"; function f(share: Share, v, t) { share.id = v; share.tags[0] = t }`,
    });
    expect(edges).toEqual(expect.arrayContaining(["v -> id", "t -> tags"]));
});

// Outline's server/env.ts: `export default new Environment()`, read everywhere
// as `env.REQUEST_TIMEOUT`.
test("gap 20: a field of an imported instance resolves", async () => {
    const edges = await crossFileEdges({
        "env.ts": `export class Environment { REQUEST_TIMEOUT = 10; get(key) { return key } } export default new Environment();`,
        "main.ts": `import env from "./env"; const k = "x"; const t = env.REQUEST_TIMEOUT; const v = env.get(k);`,
    });
    expect(edges).toEqual(expect.arrayContaining(["REQUEST_TIMEOUT -> t", "k -> key"]));
});

test("gap 20: an imported instance held in a variable resolves", async () => {
    expect(await crossFileEdges({
        "env.ts": `class Environment { TIMEOUT = 10 } const env = new Environment(); export default env;`,
        "main.ts": `import env from "./env"; const t = env.TIMEOUT;`,
    })).toContain("TIMEOUT -> t");
});

// The receiver's class is imported, and so is the class of the field it reads.
test("gap 20: a chain of fields resolves across several files", async () => {
    const edges = await crossFileEdges({
        "req.ts": `export class Req { add(d) { return d } } export class Other { add(e) { return e } }`,
        "ctx.ts": `import { Req } from "./req"; export class Ctx { r: Req }`,
        "main.ts": `import { Ctx } from "./ctx"; function f(c: Ctx, x) { c.r.add(x) }`,
    });
    expect(edges).toContain("x -> d");
    expect(edges).not.toContain("x -> e");
});

test("gap 20: an imported interface types no receiver", async () => {
    const edges = await crossFileEdges({
        "models.ts": `export interface I { id: string } export class A { id = "a" }`,
        "main.ts": `import { I } from "./models"; function f(i: I) { const x = i.id; return x }`,
    });
    expect(edges).not.toContain("id -> x");
});

// Outline's models and stores inherit most members from a base class in
// another file: `this.rootStore.policies.remove(id)` is Store's `remove`, and
// a Sequelize model's `id` is declared on IdModel.
test("gap 20: a member inherited from a superclass in another file resolves", async () => {
    const edges = await crossFileEdges({
        "base.ts": `export class Store { items = []; remove(id) { return id } }`,
        "policies.ts": `import { Store } from "./base"; export class PoliciesStore extends Store { extra = 1 }`,
        "main.ts": `import { PoliciesStore } from "./policies"; function f(p: PoliciesStore, x) { p.remove(x); const all = p.items; return all }`,
    });
    expect(edges).toEqual(expect.arrayContaining(["x -> id", "items -> all"]));
});

// The subclass's own member wins over the inherited one.
test("gap 20: a subclass's own member shadows the inherited one across files", async () => {
    const edges = await crossFileEdges({
        "base.ts": `export class Store { remove(id) { return id } }`,
        "policies.ts": `import { Store } from "./base"; export class PoliciesStore extends Store { remove(key) { return key } }`,
        "main.ts": `import { PoliciesStore } from "./policies"; function f(p: PoliciesStore, x) { p.remove(x) }`,
    });
    expect(edges).toContain("x -> key");
    expect(edges).not.toContain("x -> id");
});

// ==== Gap 26: destructured parameters ====

// `function documentCreator(ctx, { title, text, … })` declares one parameter
// per position, but the parameter list was flat — one entry per *name* — so
// arguments matched names by position: the whole second argument landed on
// `title`, and the third argument on `text`. Outline's GitLab plugin showed it
// as `teamId -> accessToken`.
test("gap 26: an object-literal argument's properties reach the destructured names", () => {
    const edges = feedsWithMarks(
        `function create(ctx, { title, text }) { return title } const c = 1; const t = "a"; const x = "b"; create(c, { title: t, text: x });`);
    expect(edges).toEqual(expect.arrayContaining(["c -> ctx", "t -> title", "x -> text"]));
    expect(edges).not.toContain("t -> text");
    expect(edges).not.toContain("x -> title");
});

test("gap 26: shorthand and renamed properties reach the right names", () => {
    const edges = feedsWithMarks(
        `function f({ id, name: label }) { return label } const id = 1; const n = "a"; f({ id, name: n });`);
    expect(edges).toEqual(expect.arrayContaining(["id -> id", "n -> label"]));
    expect(edges).not.toContain("n -> id");
});

test("gap 26: a parameter after a destructured one gets its own argument", () => {
    const edges = feedsWithMarks(
        `function f({ a, b }, after) { return after } const o = {}; const z = 1; f(o, z);`);
    expect(edges).toContain("z -> after");
    expect(edges).not.toContain("z -> b");
});

// Passing a whole object to a destructured parameter splits it into every
// name, exactly as `const { a, b } = o` does.
test("gap 26: a non-literal argument feeds every destructured name", () => {
    expect(feedsWithMarks(`function f({ a, b }) { return a } const o = {}; f(o);`))
        .toEqual(expect.arrayContaining(["o -> a", "o -> b"]));
});

test("gap 26: a property the callee doesn't destructure flows nowhere", () => {
    const edges = feedsWithMarks(`function f({ a }) { return a } const x = 1; const y = 2; f({ a: x, other: y });`);
    expect(edges).toContain("x -> a");
    expect(edges.filter((e) => e.startsWith("y ") || e.startsWith("~y "))).toEqual([]);
});

test("gap 26: a destructured rest collects the other properties", () => {
    expect(feedsWithMarks(`function f({ a, ...rest }) { return rest } const x = 1; const y = 2; f({ a: x, b: y });`))
        .toEqual(expect.arrayContaining(["x -> a", "y -> rest"]));
});

test("gap 26: a destructured parameter with a default still maps by key", () => {
    expect(feedsWithMarks(`function f({ a, b } = {}) { return a } const x = 1; f({ b: x });`)).toContain("x -> b");
});

// A plain parameter receiving an object literal gets the whole object, so
// every property flows into it, as before.
test("gap 26: a plain parameter receives every property of an object literal", () => {
    expect(feedsWithMarks(`function f(opts) { return opts } const x = 1; const y = 2; f({ a: x, b: y });`))
        .toEqual(expect.arrayContaining(["x -> opts", "y -> opts"]));
});

test("gap 26: destructured parameters map by key across files", async () => {
    const edges = await crossFileEdges({
        "creator.ts": `export function create(ctx, { title, text }) { return title }`,
        "main.ts": `import { create } from "./creator"; const c = 1; const t = "a"; const x = "b"; create(c, { title: t, text: x });`,
    });
    expect(edges).toEqual(expect.arrayContaining(["c -> ctx", "t -> title", "x -> text"]));
    expect(edges).not.toContain("x -> title");
});

test("gap 26: a method's destructured parameter maps by key across files", async () => {
    const edges = await crossFileEdges({
        "svc.ts": `export class Svc { static make({ id, name }) { return id } }`,
        "main.ts": `import { Svc } from "./svc"; const i = 1; const n = "a"; Svc.make({ id: i, name: n });`,
    });
    expect(edges).toEqual(expect.arrayContaining(["i -> id", "n -> name"]));
    expect(edges).not.toContain("n -> id");
});

// ==== Edge shapes: what arrives, not only where ====

// An edge said a value reached a target, never what arrived: the value itself,
// a part of it, something computed from it. `title -> title` and
// `title.trim() -> title` looked the same. Each feed now says.
/** `name -[shape]-> target`, `->` alone for the value itself; `~` for inferred. */
function feedsWithShapes(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                const arrow = fed.shape && fed.shape !== "same" ? `-[${fed.shape}]->` : "->";
                output.push(`${fed.inferred ? "~" : ""}${decl.name} ${arrow} ${fed.name}`);
            }
        }
    }
    return output.sort();
}

test("shape: the value itself carries no label, through await, `!`, `as`, `??` and ternaries", () => {
    expect(feedsWithShapes(`const a = 1; const b = 2; const c = true; async function f() { const x = await a; const y = (b as any)!; const z = c ? a : b ?? a; return x }`))
        .toEqual(expect.arrayContaining(["a -> x", "b -> y", "a -> z", "b -> z"]));
});

test("shape: an argument reaching a parameter is the value itself", () => {
    expect(feedsWithShapes(`function g(p) { return p } const a = 1; g(a);`)).toContain("a -> p");
});

test("shape: reading a property gives a part", () => {
    expect(feedsWithShapes(`const share = { id: 1 }; const id = share.id; const k = share["id"];`))
        .toEqual(expect.arrayContaining(["share -[part]-> id", "share -[part]-> k"]));
});

test("shape: putting a value in an object or array contains it", () => {
    expect(feedsWithShapes(`const data = 1; const req = { body: data }; const list = [data]; const copy = { ...req };`))
        .toEqual(expect.arrayContaining(["data -[contained]-> req", "data -[contained]-> list", "req -[contained]-> copy"]));
});

test("shape: arithmetic, templates and method calls compute something new", () => {
    expect(feedsWithShapes(`const title = " a "; const n = 1; const t = title.trim(); const s = \`x\${title}\`; const m = n + 1; const u = -n;`))
        .toEqual(expect.arrayContaining(["title -[computed]-> t", "title -[computed]-> s", "n -[computed]-> m", "n -[computed]-> u"]));
});

test("shape: a call's result is labelled as one", () => {
    const edges = feedsWithShapes(`function make() { return 1 } const out = make();`);
    expect(edges).toContain("make -[result]-> out");
});

// The strongest change wins: a part of a value, put in an object, is contained;
// a part of a value, computed with, is computed.
test("shape: nested changes keep the strongest", () => {
    expect(feedsWithShapes(`const share = { id: 1 }; const req = { id: share.id }; const n = share.id + 1;`))
        .toEqual(expect.arrayContaining(["share -[contained]-> req", "share -[computed]-> n"]));
});

// Gap 26: `f({ title: t })` into a destructured `{ title }` hands over `t`
// itself; into a plain `opts` parameter, `t` arrives inside the object.
test("shape: an object-literal argument's property is the value itself for a destructured parameter, contained for a plain one", () => {
    expect(feedsWithShapes(`function f({ title }) { return title } const t = 1; f({ title: t });`)).toContain("t -> title");
    expect(feedsWithShapes(`function f(opts) { return opts } const t = 1; f({ title: t });`)).toContain("t -[contained]-> opts");
});

test("shape: a field read through `this` and a typed receiver", () => {
    const edges = feedsWithShapes(`class C { v = 1; go() { const a = this.v; const b = this.v.length; return a } }`);
    expect(edges).toEqual(expect.arrayContaining(["v -> a", "v -[part]-> b"]));
});

// Shapes reach the graph: each occurrence says what arrived there, and an edge
// whose every occurrence agrees says it too.
test("shape: graph edges carry the shape their occurrences agree on", async () => {
    const dir = await fixtureDir({ "a.ts": `const share = { id: 1 }; const id = share.id; const same = share;` });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const byId = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const shaped = graph.edges.map((e) => `${byId.get(e.source)} ${e.shape ? `-[${e.shape}]->` : "->"} ${byId.get(e.target)}`);
    expect(shaped).toEqual(expect.arrayContaining(["share -[part]-> id", "share -> same"]));
});

test("shape: an argument to an imported function keeps the shape it had at the call", async () => {
    const edges = await crossFileEdgesWithShapes({
        "util.ts": `export function greet(name) { return name }`,
        "main.ts": `import { greet } from "./util"; const who = { n: "ada" }; greet(who.n);`,
    });
    expect(edges).toContain("who -[part]-> name");
});

async function crossFileEdgesWithShapes(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const byId = new Map(graph.nodes.map((n) => [n.id, n.name]));
    return graph.edges.map((e) => `${byId.get(e.source)} ${e.shape ? `-[${e.shape}]->` : "->"} ${byId.get(e.target)}`).sort();
}

// ==== Object properties: which part ====

// `{ body: data }` puts `data` under `.body`; `share.id` takes `.id` out. The
// property is recorded on the feed, so a trace can keep a value stored under
// one property from leaking out through a read of another (vena-trace).
/** `name -[shape .key]-> target`, `into`/`from` printed as the property. */
function feedsWithKeys(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                const key = fed.into ?? fed.from;
                const label = fed.shape && fed.shape !== "same" ? `-[${fed.shape}${key ? ` .${key}` : ""}]->` : "->";
                output.push(`${fed.inferred ? "~" : ""}${decl.name} ${label} ${fed.name}`);
            }
        }
    }
    return output.sort();
}

test("properties: storing under a property records it", () => {
    expect(feedsWithKeys(`const data = 1; const meta = 2; const req = { body: data, meta };`))
        .toEqual(expect.arrayContaining(["data -[contained .body]-> req", "meta -[contained .meta]-> req"]));
});

test("properties: reading a property records it", () => {
    expect(feedsWithKeys(`const share = { id: 1 }; const id = share.id;`)).toContain("share -[part .id]-> id");
});

test("properties: destructuring a declaration reads each property", () => {
    expect(feedsWithKeys(`const o = { a: 1, b: 2 }; const { a, b: renamed } = o;`))
        .toEqual(expect.arrayContaining(["o -[part .a]-> a", "o -[part .b]-> renamed"]));
});

// Gap 26: a whole object passed to a destructured parameter splits into its
// properties; one property of an object-literal argument going into a plain
// parameter is stored under that property.
test("properties: destructured parameters and object-literal arguments record the property", () => {
    expect(feedsWithKeys(`function f({ a, b }) { return a } const o = {}; f(o);`))
        .toEqual(expect.arrayContaining(["o -[part .a]-> a", "o -[part .b]-> b"]));
    expect(feedsWithKeys(`function f(endpoints) { return endpoints } const auth = "a"; f({ authorizationURL: auth });`))
        .toContain("auth -[contained .authorizationURL]-> endpoints");
});

// Only the outermost object's property is kept: deeper nesting, arrays and
// spreads lose it rather than guess.
test("properties: nesting keeps the outermost property, arrays and spreads keep none", () => {
    expect(feedsWithKeys(`const x = 1; const o = { outer: { inner: x } };`)).toContain("x -[contained .outer]-> o");
    expect(feedsWithKeys(`const x = 1; const o = { list: [x] };`)).toContain("x -[contained .list]-> o");
    expect(feedsWithKeys(`const x = 1; const a = [x];`)).toContain("x -[contained]-> a");
});

// A value Vena only assumes passes through a call it can't see — `new URL(u)`,
// `Math.min(t, 1)` — comes out as that call's result: computed, not the value.
test("shapes: passing through an unresolved call is computed", () => {
    expect(feedsWithShapes(`const u = "x"; const host = new URL(u).hostname;`)).toContain("~u -[computed]-> host");
    expect(feedsWithShapes(`const t = 1; const capped = Math.min(t, 10);`)).toContain("~t -[computed]-> capped");
});

// ==== Parameters typed by the function type they're declared as ====

// Hono's mount(): `const handler: MiddlewareHandler = async (c, next) => { … c.req.raw … }`.
// `c` has no annotation of its own; its type comes from `MiddlewareHandler`,
// declared as `(c: Context, next: Next) => …`. Without it `c.req.raw` resolved
// to nothing, and the trace never showed the request reaching mount().
const CTX = `class Req { raw = 1 } class Other { raw = 2 } class Ctx { req = new Req() }`;

test("context types: a function declared as a function type takes its parameter types", () => {
    expect(feedsWithMarks(`${CTX} type Handler = (c: Ctx, next: any) => any; const h: Handler = async (c, next) => { const r = c.req.raw; return r };`))
        .toContain("raw -> r");
});

test("context types: a function returned where a function type is declared takes its parameter types", () => {
    expect(feedsWithMarks(`${CTX} type Handler = (c: Ctx) => any; const mw = (): Handler => { return async function (c) { const r = c.req.raw; return r } };`))
        .toContain("raw -> r");
    expect(feedsWithMarks(`${CTX} type Handler = (c: Ctx) => any; const mw = (): Handler => async (c) => { const r = c.req.raw; return r };`))
        .toContain("raw -> r");
});

test("context types: a parameter's own annotation wins", () => {
    const edges = feedsWithMarks(`class Req { raw = 1 } class Other { own = 2 } class Ctx { req = new Req() } type Handler = (c: Ctx) => any; const h: Handler = (c: Other) => { const a = c.own; const b = c.req; return a };`);
    expect(edges).toContain("own -> a");
    expect(edges).not.toContain("req -> b");
});

test("context types: a type that isn't a function type gives nothing", () => {
    const edges = feedsWithMarks(`${CTX} type NotFn = Ctx; const h: NotFn = (c) => { const r = c.req.raw; return r };`);
    expect(edges).not.toContain("raw -> r");
});

test("context types: the function type and the class can be in other files", async () => {
    const edges = await crossFileEdges({
        "ctx.ts": `export class Req { raw = 1 } export class Ctx { req = new Req() }`,
        "types.ts": `import type { Ctx } from "./ctx"; export type Handler = (c: Ctx, next: any) => Promise<void>;`,
        "main.ts": `import type { Handler } from "./types"; const h: Handler = async (c, next) => { const r = c.req.raw; return r };`,
    });
    expect(edges).toContain("raw -> r");
});

// ==== Conditions: when a value moves ====

// A trace said where a value goes, never when. `return candidate` inside
// `if (files.has(candidate))` only hands it back when the file exists, and the
// early `if (files.has(base)) return base;` before it means only when that's
// false — what a person reading the trace most needs to know.

/** The conditions on each use that carries a value, as `name: cond, cond`. */
function conditionsOf(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            if (!use.when) continue;
            output.push(`${decl.name}@${use.line}: ${use.when.map((g) => `${g.not ? "not " : ""}${source.slice(g.range[0], g.range[1])}`).join(", ")}`);
        }
    }
    return output.sort();
}

test("a use inside an if runs only when the test is true; inside else, when it's false", () => {
    expect(conditionsOf(`function f(a, ok) {\nlet x;\nif (ok) { x = a; } else { x = 0 + a; }\nreturn x; }`)).toEqual([
        "a@3: not ok",
        "a@3: ok",
    ]);
});

test("an early exit before a statement is a condition on it", () => {
    expect(conditionsOf(`function f(base, files, ext) {\nif (files.has(base)) return base;\nfor (const e of ext) {\nconst c = base + e;\nif (files.has(c)) return c;\n}\n}`)).toEqual([
        "base@2: files.has(base)",
        "base@4: not files.has(base)",
        "c@5: files.has(c), not files.has(base)",
        "c@5: not files.has(base)",
        "e@4: not files.has(base)",
        "ext@3: not files.has(base)",
    ]);
});

test("&& and ternaries are conditions too; a function boundary stops them", () => {
    expect(conditionsOf(`function f(a, b, ok) {\nconst x = ok && a;\nconst y = ok ? a : b;\nif (ok) { const g = () => { return a; }; }\n}`)).toEqual([
        "a@2: ok",
        "a@3: ok",
        "b@3: not ok",
    ]);
});

test("a return records its own line and conditions on the function", () => {
    const ast = parse(`function pick(base, files) {\n  if (files.has(base)) return base;\n  const c = base + ".ts";\n  if (files.has(c)) return c;\n}`, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const pick = results.declarations.find((d) => d.name === "pick")!;
    const c = pick.returns!.find((r) => r.name === "c")!;
    expect(c.at!.map((a) => a.line)).toEqual([4]);
    expect(c.at![0]!.when!.length).toBe(2);
});

test("a for...of variable is one element of what it loops over", () => {
    expect(feedsWithKeys(`const xs = [1]; const o = { list: [2] }; for (const x of xs) {} for (const y of o.list) {}`)).toEqual([
        "o -[part .list]-> y",
        "xs -[part]-> x",
    ]);
});
