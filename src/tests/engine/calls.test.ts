/**
 * Calls: arguments into parameters through unresolved callees (gap 18),
 * callees declared later (gap 19), and call-site resolution (gaps 1 and 8).
 */
import { expect, test } from 'bun:test';
import { crossFileEdges, feedsByLine, feedsWithMarks, linkFixture, lookups, useCounts } from './helpers';

// ==== Gap 18: argument flow through an unresolved callee ====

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

test("gap 18: a call in statement position ends its argument at the call", () => {
    // No enclosing target means there is nothing to pass through to — the
    // 46.7% bucket on Hono. The value ends at the call instead of vanishing.
    expect(feedsWithMarks(`const z = 1; console.log(z);`)).toEqual(["z -> console.log()"]);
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
    // Its own call inside, and the function itself flowing into `g`.
    expect(useCounts(`const g = function fact(n) { return fact(n) }`).fact).toBe(2);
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
