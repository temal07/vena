/**
 * Edge shapes: what arrives (the value, a part of it, the value stored in
 * something, a result) and which property.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { crossFileEdgesWithShapes, feedsWithKeys, feedsWithPaths, feedsWithShapes, fixtureDir } from './helpers';

// ==== Edge shapes: what arrives, not only where ====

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
    const edges = feedsWithShapes(`class C { v = 1; go() { const a = this.v; const b = this.v.n; const c = this.v.length; return a } }`);
    expect(edges).toEqual(expect.arrayContaining(["v -> a", "v -[part]-> b"]));
    // `.length` is a fact about the value, not part of it.
    expect(edges.some((e) => e.endsWith("-> c"))).toBe(false);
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

// ==== Object properties: which part ====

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

test("properties: destructuring past `||`, `??`, `await` or a cast still reads each property", () => {
    expect(feedsWithKeys(`const o = { a: 1 }; const { a } = o || {};`)).toContain("o -[part .a]-> a");
    expect(feedsWithKeys(`const o = { b: 1 }; const { b } = (o as any) ?? {};`)).toContain("o -[part .b]-> b");
});

// `o.k = v` on a plain object: v is stored in o under `.k`, as `{ k: v }` would.
test("properties: writing a property of a plain object stores the value in it", () => {
    expect(feedsWithKeys(`const x = 1; const o: any = {}; o.k = x;`)).toContain("x -[contained .k]-> o");
    // Deeper writes keep the outer property; a computed key, none.
    expect(feedsWithKeys(`const x = 1; const o: any = {}; o.a.b = x;`)).toContain("x -[contained .a]-> o");
    expect(feedsWithKeys(`const x = 1; const i = 0; const arr: any[] = []; arr[i] = x;`)).toContain("x -[contained]-> arr");
});

// `const { j } = { k: x }`: j takes `.j`, and x sits under `.k`, so x never
// reaches j. It used to, labelled `.k`.
test("properties: destructuring an object literal gives each name only its own property's value", () => {
    const edges = feedsWithKeys(`const x = 1; const y = 2; const { j, k: renamed } = { k: x, j: y };`);
    expect(edges).toEqual(expect.arrayContaining(["x -> renamed", "y -> j"]));
    expect(edges.filter((e) => e.startsWith("x ") && e.endsWith(" j"))).toEqual([]);
    expect(edges.filter((e) => e.startsWith("y ") && e.endsWith(" renamed"))).toEqual([]);
});

test("properties: destructuring an object literal keeps what happened to the value before it went in", () => {
    expect(feedsWithKeys(`const o = { id: 1 }; const { k } = { k: o.id };`)).toContain("o -[part .id]-> k");
    expect(feedsWithKeys(`const x = 1; const { k } = { k: { inner: x } };`)).toContain("x -[contained .inner]-> k");
});

test("properties: a destructuring rest still holds the properties it doesn't name", () => {
    expect(feedsWithKeys(`const x = 1; const { j, ...rest } = { k: x, j: 2 };`)).toContain("x -[contained .k]-> rest");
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

// Only the outermost object's property is kept; an array literal's elements
// are under their positions, and a spread loses it rather than guess.
test("properties: nesting keeps the outermost property, an array literal's elements are under their positions", () => {
    expect(feedsWithKeys(`const x = 1; const o = { outer: { inner: x } };`)).toContain("x -[contained .outer]-> o");
    expect(feedsWithKeys(`const x = 1; const o = { list: [x] };`)).toContain("x -[contained .list]-> o");
    expect(feedsWithKeys(`const x = 1; const a = [x];`)).toContain("x -[contained .0]-> a");
    expect(feedsWithKeys(`const x = 1; const a = [...ys, x];`)).toContain("x -[contained .[]]-> a");
});

// A value Vena only assumes passes through a call it can't see — `new URL(u)`,
// `Math.min(t, 1)` — comes out as that call's result: computed, not the value.
test("shapes: passing through an unresolved call is computed", () => {
    expect(feedsWithShapes(`const u = "x"; const host = new URL(u).hostname;`)).toContain("~u -[computed]-> host");
    expect(feedsWithShapes(`const t = 1; const capped = Math.min(t, 10);`)).toContain("~t -[computed]-> capped");
});

// ==== Callbacks: `xs.map((x) => …)` ====

// `for (const x of xs)` linked xs to x; `xs.map((x) => …)` linked nothing, so
// every value handled inside a callback looked like it came from nowhere. On
// Provisr that hid a duplicated check: the same `rule.direction === "ingress"`
// in a for-of and in a `.map`, only one of them traceable to `data`.

test("each item of the receiver lands in the callback's parameter, like for-of", () => {
    expect(feedsWithKeys(`function f(group) { group.rules.map((rule, i) => rule.source); }`)).toEqual([
        "group -[part .rules]-> rule",
    ]);
    expect(feedsWithKeys(`function f(xs) { (xs ?? []).some(function (x) { return x; }); }`)).toEqual([
        "xs -[part]-> x",
    ]);
});

test("reduce puts the item second; sort puts it in both", () => {
    expect(feedsWithKeys(`function f(xs) { const total = xs.reduce((sum, item) => sum + item.n, 0); }`)).toEqual([
        "xs -[computed]-> total",
        "xs -[part .[]]-> item",
    ]);
    expect(feedsWithKeys(`function f(m) { m.items.sort((a, b) => a.n - b.n); }`)).toEqual([
        "m -[part .items]-> a",
        "m -[part .items]-> b",
    ]);
});

test("only the call's own receiver, and only an inline callback", () => {
    // `foo(xs)` is an argument of foo, not the receiver; `g` is not written
    // here, only passed into a call whose result nothing takes.
    expect(feedsWithKeys(`function f(xs, g) { xs.map(g); foo(xs).map((z) => z); }`)).toEqual(["g -> xs.map()"]);
});

// ==== Full field path ====

// A part feed kept only the first property taken: `process.env.ADMIN_EMAILS`
// arrived as `.env`, so two places reading different variables looked like
// the same data, and two reading the same one couldn't be told apart from
// that. `fromPath` keeps every property in the row; `from` is unchanged.

test("a part keeps every property taken in a row", () => {
    expect(feedsWithPaths(`const admins = process.env.ADMIN_EMAILS;`)).toEqual([
        "process -[part env.ADMIN_EMAILS]-> admins",
    ]);
    expect(feedsWithPaths(`function f(c) { const m = c.req.raw!.method; const id = c.id; }`)).toEqual([
        "c -[part id]-> id",
        "c -[part req.raw.method]-> m",
    ]);
});

test("the path stops at a method call, and goes through a computed key as an element", () => {
    // `x.a.b()` computes from x.a: not a part. `x.c[k].d` is `.d` of any element of `.c`.
    expect(feedsWithPaths(`function f(x, k) { const a = x.a.b(); const b = x.c[k].d; }`)).toEqual(["x -[part c.[].d]-> b"]);
});

test("both branches of a ternary keep their own path", () => {
    expect(feedsWithPaths(`const v = ok ? process.env.ADMIN_EMAILS : process.env.NEXT_PUBLIC_ADMIN_EMAILS;`)).toEqual([
        "process -[part env.ADMIN_EMAILS]-> v",
        "process -[part env.NEXT_PUBLIC_ADMIN_EMAILS]-> v",
    ]);
});
