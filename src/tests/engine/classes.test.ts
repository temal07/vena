/**
 * Classes: instance fields (gap 20), constructors through `new` and
 * `super`, and class-field functions and static methods (gap 25).
 */
import { parse } from '@typescript-eslint/typescript-estree';
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { collectVariables } from '../../scripts/engine';
import { crossFileEdges, feedsByLine, feedsWithMarks, fieldsOf, fixtureDir } from './helpers';

// ==== Gap 20: instance fields ====
//
// `this.x = y` used to produce no edge, and neither did a read of `this.x`, so
// a value stored on an object went nowhere. A field is now one node per class
// and name, and exists only once something declares or writes it.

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

// A class declared inside a function was looked for only among the file's
// top-level names, so `new C(x).v` there read nothing (flow case c16).
test("an instance of a class declared inside a function reads that class's fields", () => {
    expect(feedsWithMarks(`function run(secret) { class C { v; constructor(v) { this.v = v } } const c = new C(secret); const out = c.v }`))
        .toContain("v -> out");
    // The nearest class of that name wins over the file's.
    const edges = feedsByLine([
        "class C { v = 1 }",
        "function run(secret) { class C { v; constructor(v) { this.v = v } } const c = new C(secret); const out = c.v }",
    ]);
    expect(edges).toContain("v@2 -> out@2");
    expect(edges).not.toContain("v@1 -> out@2");
});
