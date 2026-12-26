/**
 * How each use is used: the chain applied to the value, then its role.
 * Tool 1 prints these; tool 2 compares them.
 */
import { expect, test } from 'bun:test';
import { howOf } from './helpers';

test("property reads and method calls form the chain, in order", () => {
    expect(howOf(`function f(email) { const key = email.trim().toLowerCase(); }`)).toEqual([
        'email@1: .trim() .toLowerCase() → stored key',
    ]);
});

test("the tool 1 design example: checked, read, passed, changed", () => {
    expect(howOf(`function f(res, h) {\nif (res) {}\nexpect(res.status).toBe(200);\nexpect(res);\nres.headers = h;\n}`)).toEqual([
        'res@2: checked',
        'res@3: .status → passed expect',
        'res@4: passed expect',
        'res@5: changed .headers',
        'h@5: stored res.headers',
    ]);
});

test("comparisons and arithmetic keep the other side", () => {
    expect(howOf(`function f(res, n) { if (res.status === 200) {} const m = n + 1; if (n < res.max) {} }`)).toEqual([
        'res@1: .status → compared === 200',
        'n@1: computed + 1',
        'n@1: compared < res.max',
        'res@1: .max → compared < n',
    ]);
});

test("backtest: Carbon's row.isSelected && !row.disabled", () => {
    expect(howOf(`function f(row) { return row.isSelected && !row.disabled; }`)).toEqual([
        'row@1: .isSelected → checked &&',
        'row@1: .disabled → checked !',
    ]);
});

test("backtest: re-reading a list from a string", () => {
    expect(howOf(`function isAdmin(raw, email) { return raw.split(",").map((s) => s.trim()).includes(email); }`)).toEqual([
        'raw@1: .split(",") .map(fn) .includes(email) → returned',
        's@1: .trim() → returned',
        'email@1: passed .includes',
    ]);
});

test("await, optional chaining, non-null and casts don't break the chain", () => {
    expect(howOf(`async function f(res, u) { const body = await res.json(); const n = u?.profile!.name as string; }`)).toEqual([
        'res@1: .json() await → stored body',
        'u@1: .profile .name → stored n',
    ]);
});

test("writes: a property of the value, or the variable itself", () => {
    expect(howOf(`function f(o, n) { o.count++; o.total += n; delete o.tmp; n = 0; }`)).toEqual([
        'o@1: changed .count ++',
        'o@1: changed .total +=',
        'n@1: stored o.total',
        'o@1: changed .tmp delete',
        'n@1: reassigned',
    ]);
});

test("defaults, conditions, typeof, switch", () => {
    expect(howOf(`function f(a, b, c) { const x = a ?? "none"; const y = b ? 1 : 2; if (typeof c === "string") {} switch (a) {} }`)).toEqual([
        'a@1: defaulted ?? "none"',
        'b@1: checked',
        'c@1: checked typeof',
        'a@1: compared switch',
    ]);
});

test("placed in objects and arrays, spread, iterated, formatted, thrown, key", () => {
    expect(howOf(`function f(a, b, c, d, e, g, k) { const o = { id: a, b }; const l = [c, ...d]; for (const x of e) {} const s = \`\${g}\`; const v = o[k]; throw a; }`)).toEqual([
        'a@1: placed { id }',
        'b@1: placed { b }',
        'c@1: placed []',
        'd@1: spread',
        'e@1: iterated',
        'g@1: formatted',
        'o@1: [] → stored v',
        'k@1: key o',
        'a@1: thrown',
    ]);
});

test("a call that is a statement on its own", () => {
    expect(howOf(`function f(res) { res.headers.set("x", "1"); }`)).toEqual([
        'res@1: .headers .set("x", "1") → statement',
    ]);
});

test("calling the value itself, and passing to new", () => {
    expect(howOf(`function f(cb, opts) { cb(1).then(() => {}); new Client(opts); }`)).toEqual([
        'cb@1: (1) .then(fn) → statement',
        // The callback is a value too, handed to `.then`.
        '(anonymous)@1: -',
        'opts@1: passed new Client',
    ]);
});

test("returns, including an arrow's expression body", () => {
    expect(howOf(`function f(a) { return a.id; }\nconst g = (b) => b.name;`)).toEqual([
        'a@1: .id → returned',
        'b@2: .name → returned',
    ]);
});

test("JSX: rendered, with the attribute it goes into", () => {
    expect(howOf(`function C(props) { return <div title={props.title}>{props.body}</div>; }`)).toEqual([
        'props@1: .title → rendered title',
        'props@1: .body → rendered',
    ]);
});

test("long arguments and long chains are cut short", () => {
    const long = "x".repeat(60);
    const [line] = howOf(`function f(q) { q.a().b().c().d().e().f().g().h(); q.s("${long}"); }`);
    expect(line).toBe('q@1: .a() .b() .c() .d() .e() .f() → statement');
    expect(howOf(`function f(q) { q.s("${long}"); }`)[0]!.length).toBeLessThan(70);
});
