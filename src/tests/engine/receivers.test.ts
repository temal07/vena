/**
 * Writes through a field, typed receivers, and receivers whose class is
 * imported from another file (gap 20, continued).
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { crossFileEdges, feedsWithMarks, fixtureDir } from './helpers';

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
    expect(edges).toEqual(expect.arrayContaining(["v -> cache", "k -> seen"]));
    // The key only finds the value again; it isn't stored as one.
    expect(edges).not.toContain("k -> cache");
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
