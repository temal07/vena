/**
 * Tool 2, step 4: does anything already do these steps to this data?
 *
 * The agent's planned code (step 2) is a list of uses, each a field path and a
 * list of operations. Every place in the project reading the same data
 * (step 3) is compared with it operation by operation, and the matches are
 * gathered by the function they sit in, so one function doing three of the
 * four steps is one answer, "3 of 4", not three.
 *
 *   strong  same data, same operations (partial overlaps count)
 *   weak    a small named helper does the same operations to its own input,
 *           and the operations include a specific value (`=== "login_required"`)
 *
 * Noise rules, decided on the backtest (Hono, Outline and five reviewer-flagged
 * PRs): plain reads that only pass a value along are not matches; neither are
 * matches made only of enum comparisons, loop bounds, lone flag checks (unless
 * that is all the agent asked about), trivial single calls, calling the data's
 * own helper, or code in built and minified files.
 */
import { relative } from "path";
import { type Graph, type GraphIndex, type GraphNode, isTestFile } from "../query";
import type { Use, UseHow } from "../types";
import { type DataIndex, type Origin, type Place, splitChain } from "./origins";
import { type SnippetStep, snippetSteps } from "./snippet";

export type Match = {
    /** File, relative to the project root. */
    file: string;
    /** First and last line of the matching code (for a helper, the whole helper). */
    lines: [number, number];
    /** The first line where a matching step happens: the line to show. */
    at: number;
    /** The function the code is in, or undefined at the top level. */
    fn?: { name: string; line: number; params: string[] };
    /** Operations of the agent's code found here, out of `total`. */
    matched: number;
    total: number;
    /** The operations that match, for the answer to show. */
    ops: string[];
};

export type ExistingAnswer =
    | { error: string }
    | {
        strong: Match[]; weak: Match[];
        /** Matches left out past `MAX_MATCHES`, per group. */
        more: { strong: number; weak: number };
        /** Operations in the agent's code: the M in "N of M". */
        total: number;
        /** Steps in the agent's code reached through a call Vena can't see into. */
        inferredSteps: number;
    };

/** Most matches returned per group. */
const MAX_MATCHES = 10;
/** Longest function still counted as a "helper" for weak matches. */
const MAX_HELPER_LINES = 15;

const TRIVIAL_LITERALS = new Set(["null", "undefined", "true", "false", "0", "1", "-1", "2", '""']);
const JUDGED = new Set(["checked", "compared", "computed", "defaulted"]);
const BUILT = /(^|\/)(dist|build|static|vendor|docs\/assets|\.next|out)\/|\.min\.[cm]?js$|\.bundle\.[cm]?js$/;

/* ---------------------------------------------------------------- tokens */

/** A literal as written, quotes made uniform; anything else is `_`. */
function normArg(text: string): string {
    if (text === "fn" || text === "") return text;
    if (/^['"`]/.test(text)) return `"${text.slice(1, -1)}"`;
    if (/^-?\d/.test(text)) return text;
    return "_";
}

/** `.split(",")` stays; `.includes(email)` becomes `.includes(_)`. */
function normStep(step: string): string {
    return step.replace(/\((.*)\)$/, (_, args: string) => `(${args === "" ? "" : args.split(", ").map(normArg).join(", ")})`);
}

/** `===`, `!==`, `==` and `!=` are one comparison: testing a condition and
 *  testing its opposite handle the same case, so `!(m === "GET" || m ===
 *  "HEAD")` and `m !== "GET" && m !== "HEAD"` are the same check. */
const EQUALITY = new Set(["===", "!==", "==", "!="]);

/** The role as an operation, when it is one: `compared == "ingress"`,
 *  `checked`, `passed isPublicCidr`. Storing, returning or dropping the
 *  value is not something done *to* it. Polarity is dropped: `x` and `!x`
 *  are one check, `===` and `!==` one comparison (see EQUALITY). */
function roleToken(how: UseHow): string | undefined {
    if (JUDGED.has(how.role)) {
        const detail = (how.detail ?? "").replace(/^(&&|\|\||!)$/, "");
        const [rawOp, ...rest] = detail.split(" ");
        const op = rawOp && EQUALITY.has(rawOp) ? "==" : rawOp;
        const rhs = rest.join(" ");
        if (!rhs) return `${how.role}${op ? ` ${op}` : ""}`;
        return `${how.role} ${op} ${/^[A-Z][\w$]*\.[\w$]+$/.test(rhs) ? rhs : normArg(rhs)}`;
    }
    if (how.role === "passed" && how.detail) return `passed ${how.detail}`;
    return undefined;
}

/** A use as field path (relative to its data) and operations. */
function tokens(how: UseHow, keepFields: boolean): { fields: string; ops: string[] } {
    const { fields, steps } = keepFields ? splitChain(how.chain ?? []) : { fields: [], steps: how.chain ?? [] };
    const role = roleToken(how);
    return { fields: fields.join("."), ops: [...steps.map(normStep), ...(role ? [role] : [])] };
}

const commonPrefix = (a: string[], b: string[]) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
};

const hasSpecificValue = (op: string) =>
    (op.match(/"[^"]*"|-?\b\d+(\.\d+)?\b/g) ?? []).some((literal) => !TRIVIAL_LITERALS.has(literal));
const isEnumCompare = (op: string) => /^compared == [A-Z][\w$]*\.[\w$]+$/.test(op) || op === "compared case";
const isLoopBound = (op: string) => /^compared (<|<=|>|>=) _$/.test(op);
const isFlagCheck = (op: string) => op === "checked";
/** `x.id === y.id`: equal to some other value, no literal. */
const isVariableCompare = (op: string) => op === "compared == _";

/** Matched operations that say nothing on their own. A match made only of
 *  these is dropped — unless the agent's code is only these too. */
function weakOnly(ops: string[]): boolean {
    return ops.every((op) => isEnumCompare(op) || isLoopBound(op) || isFlagCheck(op) ||
        (!hasSpecificValue(op) && !op.startsWith("compared") && !op.startsWith("computed") && !op.startsWith("passed")));
}

/* ------------------------------------------------------------- functions */

/** The innermost function around a line, from the `endLine` functions record. */
function enclosingFinder(graph: Graph) {
    const byFile = new Map<string, GraphNode[]>();
    for (const node of graph.nodes) {
        if (node.endLine === undefined) continue;
        const list = byFile.get(node.file) ?? [];
        if (list.length === 0) byFile.set(node.file, list);
        list.push(node);
    }
    return (file: string, line: number): GraphNode | undefined => {
        let best: GraphNode | undefined;
        for (const fn of byFile.get(file) ?? []) {
            if (fn.line > line || fn.endLine! < line) continue;
            if (!best || fn.endLine! - fn.line < best.endLine! - best.line) best = fn;
        }
        return best;
    };
}

/** A function's parameter names, for `isAdminEmail(email)`. */
const paramNames = (fn: GraphNode) => (fn.params ?? []).map((p) => p.name);

/* ----------------------------------------------------------------- match */

type QueryUse = {
    fields: string; ops: string[]; via: boolean; inferred: boolean;
    /** The operations with any leading field reads dropped, for comparing
     *  with a helper's: `formatAmount(cents)` does `/ 100` to its input,
     *  and `invoice.amountCents / 100` does it to a field. */
    bare: string[];
};

/** One location's best overlap with each query use. */
type Tally = { file: string; fn?: GraphNode; best: number[]; lines: number[]; ops: Set<string> };

/**
 * Tool 2's answer for `target` (the data, resolved from the agent's address)
 * and `code` (what the agent plans to write). `nameInCode` is the name the
 * code reads the data by, when that isn't the declaration's own: an import
 * (`env` for a `default` export).
 */
export function findExisting(graph: Graph, index: GraphIndex, data: DataIndex, target: GraphNode, code: string, nameInCode = target.name): ExistingAnswer {
    const snippet = snippetSteps(code, nameInCode);
    if (snippet.error !== undefined) return { error: snippet.error };

    const query: QueryUse[] = snippet.steps
        .map((step: SnippetStep) => ({
            ...tokens(step.how, step.via.length === 0),
            bare: tokens(step.how, true).ops,
            via: step.via.length > 0,
            inferred: step.inferred === true,
        }))
        .filter((q) => q.ops.length > 0);
    const total = query.reduce((sum, q) => sum + q.ops.length, 0);
    if (total === 0) return { error: "The code reads the data but does nothing to it (no calls, checks or comparisons) — nothing to compare." };

    const rel = (file: string) => relative(graph.root, file);
    const skipFile = (file: string) => isTestFile(rel(file)) || BUILT.test(rel(file));
    const enclosing = enclosingFinder(graph);
    const projectFunctions = new Set(graph.nodes.filter((n) => n.kind === "function").map((n) => n.name));

    /* strong: same data, same operations */
    const tallies = new Map<string, Tally>();
    const tally = (use: Use): Tally => {
        const fn = enclosing(use.file, use.line);
        const key = fn ? fn.id : `${use.file}:top`;
        let t = tallies.get(key);
        if (!t) {
            t = { file: use.file, fn, best: query.map(() => 0), lines: [], ops: new Set() };
            tallies.set(key, t);
        }
        return t;
    };
    const credit = (t: Tally, q: number, k: number, line: number) => {
        if (k === 0) return;
        if (k > t.best[q]!) t.best[q] = k;
        t.lines.push(line);
        for (const op of query[q]!.ops.slice(0, k)) t.ops.add(op);
    };

    const placesOf = (origin: Origin): Place[] => data.places(origin).filter((place) => {
        if (skipFile(place.use.file)) return false;
        // Calling the data itself (`authorize(user, …)`): reuse, not a
        // duplicate — whether it's declared as a function or taken out of an
        // object (`const { authorize } = new CanCan()`).
        if (place.use.how!.chain?.[0]?.startsWith("(") && place.path === origin.path) return false;
        // `Helper.method(x)` on its own: reuse. Kept when more logic wraps the
        // call. Only a call made on the data itself — `TableCell.colors.map(f)`
        // calls `map` on a field, which says nothing about TableCell's methods.
        const method = place.use.how!.chain?.[0]?.match(/^\.([\w$]+)\(/)?.[1];
        if (method && projectFunctions.has(method) && !JUDGED.has(place.use.how!.role)) return false;
        return true;
    });

    // Where to look: the data's own origins, and — for a field the project
    // already reads through a class member (`c.req` is `Context.req`) — that
    // member's origins, for the query's fields after it. Hono hands every
    // middleware its own `c`, so only the member ties their reads together.
    const searches: { origins: Origin[]; prefix: string }[] = [{ origins: data.origins(target), prefix: "" }];
    const firstFields = new Set(query.filter((q) => !q.via && q.fields).map((q) => q.fields.split(".")[0]!));
    for (const field of firstFields) {
        const read = target.uses.find((use) => use.how?.chain?.[0] === `.${field}`);
        const member = read && data.memberAfter(read, nameInCode, field);
        if (member) searches.push({ origins: data.origins(member), prefix: field });
    }

    for (const { origins, prefix } of searches) for (const origin of origins) {
        for (const place of placesOf(origin)) {
            const placeTokens = tokens(place.use.how!, true);
            const relativePath = origin.path ? place.path.slice(origin.path.length + 1) : place.path;
            query.forEach((q, qi) => {
                if (q.via) return;
                const fields = prefix === "" ? q.fields : q.fields === prefix ? "" : q.fields.startsWith(`${prefix}.`) ? q.fields.slice(prefix.length + 1) : undefined;
                if (fields !== relativePath) return;
                const k = commonPrefix(q.ops, placeTokens.ops);
                if (k === 0) return;
                const t = tally(place.use);
                credit(t, qi, k, place.use.line);
                // What the snippet then does with the result, against what this
                // place's code does with it: the variables it flows into here.
                for (const fed of place.use.feeds ?? []) {
                    const next = index.byId.get(`${fed.file}:${fed.start}`);
                    if (!next || next.file !== place.use.file) continue;
                    for (const use of next.uses) {
                        if (!use.how || skipFile(use.file)) continue;
                        const after = tokens(use.how, false).ops;
                        query.forEach((v, vi) => {
                            if (v.via) credit(t, vi, commonPrefix(v.ops, after), use.line);
                        });
                    }
                }
            });
        }
    }

    const toMatch = (t: Tally): Match => {
        const matched = t.best.reduce((a, b) => a + b, 0);
        return {
            file: rel(t.file),
            lines: [Math.min(...t.lines), Math.max(...t.lines)],
            at: Math.min(...t.lines),
            fn: t.fn ? { name: t.fn.name, line: t.fn.line, params: paramNames(t.fn) } : undefined,
            matched, total, ops: [...t.ops],
        };
    };
    const queryIsWeakOnly = weakOnly(query.flatMap((q) => q.ops));
    // One comparison with some other value (`document.id === documentId`) is
    // everywhere; two together (`clientX !== …` and `clientY !== …`) is logic.
    const tooThin = (t: Tally) => [...t.ops].every(isVariableCompare) && t.best.reduce((a, b) => a + b, 0) < 2;
    const strong = [...tallies.values()]
        .filter((t) => t.lines.length > 0 && (queryIsWeakOnly || !weakOnly([...t.ops])) && !tooThin(t))
        .map(toMatch)
        .sort((a, b) => b.matched - a.matched || a.file.localeCompare(b.file) || a.lines[0] - b.lines[0]);

    /* weak: a small named helper does these operations to its own input */
    const strongFns = new Set(strong.flatMap((m) => (m.fn ? [`${m.file}:${m.fn.line}`] : [])));
    const weak: Match[] = [];
    for (const fn of graph.nodes) {
        if (fn.endLine === undefined || !fn.params?.length || skipFile(fn.file)) continue;
        if (fn.endLine - fn.line + 1 > MAX_HELPER_LINES || /^[A-Z]/.test(fn.name)) continue;
        if (strongFns.has(`${rel(fn.file)}:${fn.line}`)) continue;
        const best = query.map(() => 0);
        const lines: number[] = [];
        const ops = new Set<string>();
        for (const param of fn.params) {
            const node = index.byId.get(`${param.file}:${param.start}`) ?? param as GraphNode;
            for (const use of node.uses) {
                if (!use.how) continue;
                const helperOps = tokens(use.how, true).ops;
                query.forEach((q, qi) => {
                    const k = commonPrefix(q.bare, helperOps);
                    // Only operations with a specific value say "this is the same logic".
                    if (k === 0 || !q.bare.slice(0, k).some(hasSpecificValue)) return;
                    if (k > best[qi]!) best[qi] = k;
                    lines.push(use.line);
                    for (const op of q.bare.slice(0, k)) ops.add(op);
                });
            }
        }
        const matched = best.reduce((a, b) => a + b, 0);
        if (matched > 0) {
            weak.push({ file: rel(fn.file), lines: [fn.line, fn.endLine], at: Math.min(...lines), fn: { name: fn.name, line: fn.line, params: paramNames(fn) }, matched, total, ops: [...ops] });
        }
    }
    weak.sort((a, b) => b.matched - a.matched || a.file.localeCompare(b.file));

    return {
        strong: strong.slice(0, MAX_MATCHES),
        weak: weak.slice(0, MAX_MATCHES),
        more: { strong: Math.max(0, strong.length - MAX_MATCHES), weak: Math.max(0, weak.length - MAX_MATCHES) },
        total,
        inferredSteps: query.filter((q) => q.inferred).length,
    };
}
