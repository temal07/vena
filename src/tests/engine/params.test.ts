/**
 * Parameters: destructured ones (gap 26), and ones typed by the function
 * type they were declared as.
 */
import { expect, test } from 'bun:test';
import { conditionsOf, crossFileEdges, CTX, feedsWithKeys, feedsWithMarks } from './helpers';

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

// `f(c && { k: v })` passes the object literal or nothing: conditional, not
// computed. It was walked as one computed whole, so a destructured `{ k, z }`
// got v under both names, and a plain parameter lost which key v was under.
test("an object literal passed through &&, ?:, a spread or a cast keeps its keys", () => {
    for (const arg of ["c && { k: v, z: 1 }", "c ? { k: v, z: 1 } : undefined", "{ ...(c && { k: v }), z: 1 }", "{ k: v, z: 1 } as Opts", "u || { k: v, z: 1 }"]) {
        const edges = feedsWithMarks(`type Opts = {}; function f({ k, z }) { return k } function g(c, u, v) { f(${arg}) }`);
        expect(edges).toContain("v -> k");
        expect(edges).not.toContain("v -> z");
    }
    // A plain parameter gets v at `.k`; the piece keeps the condition it is
    // passed under, and the test is a check on the whole argument.
    const spread = `function f(o) {} function g(c, v) { f({ ...(c && { k: v }), z: 1 }) }`;
    expect(feedsWithKeys(spread)).toEqual(["c -[computed]-> o", "v -[contained .k]-> o"]);
    expect(conditionsOf(spread)).toEqual(["v@1: c"]);
});

// A piece that finds no parameter ended at the call as its whole argument:
// `mailer.send({ to: user.email })` lost that the email went in at `.to`.
test("a property of an object-literal argument ends at a call we can't see into under its key", () => {
    expect(feedsWithKeys(`function g(mailer, user) { mailer.send({ to: user.email }) }`)).toContain("user -[contained .to]-> mailer.send()");
    expect(feedsWithKeys(`function g(mailer, user, c) { mailer.send(c && { to: user }) }`)).toContain("user -[contained .to]-> mailer.send()");
    // Passed through to the result, it is computed from the call, under no key.
    expect(feedsWithKeys(`async function g(url, b) { const res = await fetch(url, { body: b }) }`)).toContain("~b -[computed]-> res");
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

// ==== Parameters typed by the function type they're declared as ====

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

// Hono's compose() says what it returns with the function type written out,
// `((context: Context, next?: Next) => Promise<Context>)`, not a name. Its
// returned arrow's `context` was typed by nothing, so `context.error = err`
// landed on the parameter and never on Context's `error` field.
test("context types: a function type written out gives its parameter types too", () => {
    expect(feedsWithMarks(`${CTX} const mw = (): ((c: Ctx, n?: number) => any) => { return async (c, n) => { const r = c.req.raw; return r } };`))
        .toContain("raw -> r");
    expect(feedsWithMarks(`${CTX} const h: ((c: Ctx) => any) | undefined = (c) => { const r = c.req.raw; return r };`))
        .toContain("raw -> r");
    expect(feedsWithMarks(`class Ctx { error = undefined } function compose(): (c: Ctx) => void { return (c) => { try {} catch (err) { c.error = err } } }`))
        .toContain("err -> error");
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
