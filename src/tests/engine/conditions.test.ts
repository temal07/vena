/**
 * Conditions: the `if`s, `&&`s and early returns a value moves under.
 */
import { parse } from '@typescript-eslint/typescript-estree';
import { expect, test } from 'bun:test';
import { collectVariables } from '../../scripts/engine';
import { conditionsOf, feedsWithKeys } from './helpers';

// ==== Conditions: when a value moves ====

// A trace said where a value goes, never when. `return candidate` inside
// `if (files.has(candidate))` only hands it back when the file exists, and the
// early `if (files.has(base)) return base;` before it means only when that's
// false — what a person reading the trace most needs to know.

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
        "xs -[part .[]]-> x",
    ]);
});
