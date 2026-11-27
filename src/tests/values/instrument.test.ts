/**
 * Probes: where they go, that the code still means what it meant, and that
 * every line keeps its number.
 */
import { expect, test } from 'bun:test';
import { instrument, RECORDER, type Probe } from '../../scripts/values/instrument';
import { preview } from '../../scripts/values/preview';

/** Instrument `code`, run it as a function body, and return what it gave back
 *  plus what each probe recorded. */
function run(code: string, probes: Probe[], path = "m.js") {
    const out = instrument(code, path, probes);
    const seen: Record<string, unknown[]> = {};
    // Put back whatever was there: under `vena-trace --values` this suite runs
    // with the real recorder installed.
    const g = globalThis as Record<symbol, unknown>;
    const before = g[RECORDER];
    g[RECORDER] = (id: string, v: unknown) => ((seen[id] ??= []).push(v), v);
    try {
        return { result: new Function(out.code)(), seen, out };
    } finally {
        g[RECORDER] = before;
    }
}

test("instrument: a variable is recorded after its declaration", () => {
    const { result, seen } = run(`const a = 2;\nconst c = a + 3;\nreturn c;`, [{ id: "s", name: "c", kind: "decl", line: 2 }]);
    expect(result).toBe(5);
    expect(seen).toEqual({ s: [5] });
});

test("instrument: every name a destructuring declares can be recorded", () => {
    const { seen } = run(`const { a, b: [c] } = { a: 1, b: [2] };\nreturn a + c;`, [
        { id: "a", name: "a", kind: "decl", line: 1 },
        { id: "c", name: "c", kind: "decl", line: 1 },
    ]);
    expect(seen).toEqual({ a: [1], c: [2] });
});

test("instrument: a loop variable is recorded on every pass", () => {
    const { result, seen } = run(`let n = 0;\nfor (const x of [1, 2, 3]) n += x;\nfor (let i = 0; i < 2; i++) { n += i; }\nreturn n;`, [
        { id: "x", name: "x", kind: "decl", line: 2 },
        { id: "i", name: "i", kind: "decl", line: 3 },
    ]);
    expect(result).toBe(7);
    expect(seen).toEqual({ x: [1, 2, 3], i: [0, 1] });
});

test("instrument: a parameter is recorded on entry, arrows included", () => {
    const { result, seen } = run(
        `function f(p) {\n  return p * 2;\n}\nconst g = (q) => q + 1;\nconst h = ({ r }) => ({ r });\nreturn [f(3), g(4), h({ r: 5 }).r];`,
        [
            { id: "p", name: "p", kind: "param", line: 1 },
            { id: "q", name: "q", kind: "param", line: 4 },
            { id: "r", name: "r", kind: "param", line: 5 },
        ]);
    expect(result).toEqual([6, 5, 5]);
    expect(seen).toEqual({ p: [3], q: [4], r: [5] });
});

test("instrument: a return records what it returns, only on its own lines", () => {
    const { result, seen } = run(
        `function pick(x) {\n  if (x > 0) return "pos";\n  return "neg";\n}\nconst inc = (y) => y + 1;\nreturn [pick(1), pick(-1), inc(1)];`,
        [
            { id: "r", name: "pick", kind: "return", line: 1, lines: [2] },
            { id: "a", name: "inc", kind: "return", line: 5, lines: [5] },
        ]);
    expect(result).toEqual(["pos", "neg", 2]);
    expect(seen).toEqual({ r: ["pos"], a: [2] });
});

test("instrument: probes that nest or share a spot all record, and the code still works", () => {
    // The return wraps an arrow whose parameter and result are also probed.
    const { result, seen } = run(`function f(xs) {\n  return xs.map((x) => x * 10);\n}\nreturn f([1, 2]);`, [
        { id: "ret", name: "f", kind: "return", line: 1, lines: [2] },
        { id: "x", name: "x", kind: "param", line: 2 },
        { id: "arrow", name: "anon", kind: "return", line: 2, lines: [2] },
    ]);
    expect(result).toEqual([10, 20]);
    expect(seen.x).toEqual([1, 2]);
    expect(seen.ret).toEqual([[10, 20]]);
});

test("instrument: a caught error is recorded", () => {
    const { seen } = run(`try { throw new Error("boom"); } catch (e) { return 1; }`, [{ id: "e", name: "e", kind: "catch", line: 1 }]);
    expect((seen.e![0] as Error).message).toBe("boom");
});

test("instrument: no line moves, so stack traces still point at the right line", () => {
    const code = `const a = 1;\nfunction f(p) {\n  const b = p + a;\n  return b;\n}\nexport const out = f(2);\n`;
    const { code: after } = instrument(code, "m.ts", [
        { id: "1", name: "b", kind: "decl", line: 3 },
        { id: "2", name: "p", kind: "param", line: 2 },
        { id: "3", name: "f", kind: "return", line: 2, lines: [4] },
        { id: "4", name: "out", kind: "decl", line: 6 },
    ]);
    expect(after.split("\n").length).toBe(code.split("\n").length);
    expect(after.split("\n")[2]).toStartWith("  const b = p + a;");
});

test("instrument: a probe with no spot says why, and the rest still go in", () => {
    const out = instrument(`const a = 1;`, "m.ts", [
        { id: "ok", name: "a", kind: "decl", line: 1 },
        { id: "gone", name: "zz", kind: "decl", line: 9 },
    ]);
    expect(out.placed).toEqual(["ok"]);
    expect(out.missed).toEqual([{ id: "gone", why: "no declaration of zz on line 9" }]);
});

test("instrument: TypeScript and JSX keep parsing", () => {
    expect(instrument(`const n: number = 1 as number;`, "m.ts", [{ id: "n", name: "n", kind: "decl", line: 1 }]).placed).toEqual(["n"]);
    expect(instrument(`const el = <div>{1}</div>;`, "m.tsx", [{ id: "el", name: "el", kind: "decl", line: 1 }]).placed).toEqual(["el"]);
});

/* -------------------------------------------------------------- preview */

test("preview: everyday values read the way you'd write them", () => {
    expect(preview("src/a.ts")).toBe('"src/a.ts"');
    expect(preview([1, "a", null, undefined])).toBe('[1, "a", null, undefined]');
    expect(preview({ id: 7, name: "Ada" })).toBe('{ id: 7, name: "Ada" }');
    expect(preview(new Map([["k", 1]]))).toBe('Map(1) {"k" => 1}');
    expect(preview(new Set([1, 2]))).toBe("Set(2) {1, 2}");
    expect(preview(10n)).toBe("10n");
    expect(preview(function named() {})).toBe("function named()");
    expect(preview(new Error("nope"))).toBe("Error: nope");
});

test("preview: big, deep, cyclic and hostile values stay short and never throw", () => {
    expect(preview(Array.from({ length: 50 }, (_, i) => i))).toBe("[0, 1, 2, 3, 4, … +45]");
    expect(preview({ a: { b: { c: { d: 1 } } } })).toBe("{ a: { b: {…} } }");
    const loop: Record<string, unknown> = { name: "x" };
    loop.self = loop;
    expect(preview(loop)).toBe('{ name: "x", self: [circular] }');
    const hostile = { get boom(): number { throw new Error("no"); } };
    expect(preview(hostile)).toBe("{ boom: [unreadable] }");
    class User { constructor(public id: number) {} }
    expect(preview(new User(3))).toBe("User { id: 3 }");
    expect(preview("x".repeat(500)).length).toBeLessThanOrEqual(160);
});

test("instrument: a let records each value it's given, not only its first", () => {
    const { result, seen } = run(`let sum = 0;\nfor (const x of [1, 2]) sum += x;\nsum = sum * 10;\nreturn sum;`, [{ id: "s", name: "sum", kind: "decl", line: 1 }]);
    expect(result).toBe(30);
    expect(seen.s).toEqual([0, 1, 3, 30]);
});

test("instrument: an inner variable of the same name is a different variable", () => {
    const { seen } = run(`let v = 1;\nfunction f(v) { v = 99; return v; }\n{ let v = 5; v = 6; }\nf(0);\nv = 2;\nreturn v;`, [{ id: "v", name: "v", kind: "decl", line: 1 }]);
    expect(seen.v).toEqual([1, 2]);
});
