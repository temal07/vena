/**
 * instrument.ts — put a probe at each spot a trace passes through, so running
 * the code records the values that went by.
 *
 * A probe is a call to the recorder preload.ts puts on `globalThis` under
 * `Symbol.for("vena.value")`, which records the value and hands it straight
 * back, so the code behaves exactly as before. With `R` for that lookup:
 *
 *   decl    `const c = a + b;`  →  `const c = a + b;;R("s", c);`
 *   param   `function f(p) {`  →  `function f(p) {R("h2", p);`
 *   return  `return c;`        →  `return R("h1", (c));`
 *
 * A symbol rather than a name, so nothing in the code under test can collide
 * with it or clear it by accident.
 *
 * Nothing is inserted as a new line, so every line keeps its number and a
 * stack trace still points at the right place. The file on disk is never
 * touched: this rewrites the text a test run loads (see preload.ts).
 */
import { parse, type TSESTree } from "@typescript-eslint/typescript-estree";

export type Probe = {
    /** The trace step this records for. */
    id: string;
    name: string;
    /** decl: a variable declared on `line`. param / catch: a parameter declared
     *  on `line`. return: the value returned on each of `lines`. */
    kind: "decl" | "param" | "catch" | "return";
    line: number;
    lines?: number[];
};

export type Instrumented = {
    code: string;
    /** Probes that found their spot. */
    placed: string[];
    /** Probes that didn't, with why. */
    missed: { id: string; why: string }[];
};

/** Replace [start, end) with `wrap(the text there, edits inside it applied)`;
 *  an insertion has start === end. */
type Edit = { start: number; end: number; wrap: (inner: string) => string };

/** Where the recorder lives on globalThis. */
export const RECORDER = Symbol.for("vena.value");
const call = (id: string, expr: string) => `globalThis[Symbol.for("vena.value")](${JSON.stringify(id)}, ${expr})`;

/** The identifiers a binding pattern introduces: `a`, `{ a, b: [c] }`, `...rest`, `x = 1`. */
function leaves(pattern: TSESTree.Node | null | undefined, out: TSESTree.Identifier[] = []): TSESTree.Identifier[] {
    if (!pattern) return out;
    switch (pattern.type) {
        case "Identifier": out.push(pattern); break;
        case "ObjectPattern": for (const p of pattern.properties) leaves(p.type === "Property" ? p.value : p, out); break;
        case "ArrayPattern": for (const e of pattern.elements) leaves(e, out); break;
        case "RestElement": leaves(pattern.argument, out); break;
        case "AssignmentPattern": leaves(pattern.left, out); break;
        case "TSParameterProperty": leaves(pattern.parameter, out); break;
    }
    return out;
}

const binds = (pattern: TSESTree.Node | null | undefined, name: string, line: number) =>
    leaves(pattern).some((id) => id.name === name && id.loc.start.line === line);

/** Every node with its parent, in source order; `parents` is filled as it goes. */
function walk(root: TSESTree.Node, parents: Map<TSESTree.Node, TSESTree.Node>, visit: (node: TSESTree.Node, parent: TSESTree.Node | undefined) => void): void {
    const go = (node: TSESTree.Node, parent: TSESTree.Node | undefined) => {
        if (parent) parents.set(node, parent);
        visit(node, parent);
        for (const [key, value] of Object.entries(node)) {
            if (key === "parent" || !value || typeof value !== "object") continue;
            if (Array.isArray(value)) { for (const v of value) if (v && typeof v.type === "string") go(v, node); }
            else if (typeof (value as TSESTree.Node).type === "string") go(value as TSESTree.Node, node);
        }
    };
    go(root, undefined);
}

const isFunction = (n: TSESTree.Node): n is TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression =>
    n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";

/** Record `name` at the start of a body: inside a block's `{`, or around a
 *  single statement or expression. */
function atBodyStart(body: TSESTree.Node, id: string, name: string, expression: boolean): Edit {
    if (body.type === "BlockStatement" || body.type === "StaticBlock") {
        const at = body.range[0] + 1;
        return { start: at, end: at, wrap: () => `${call(id, name)};` };
    }
    if (expression) return { start: body.range[0], end: body.range[1], wrap: (inner) => `(${call(id, name)}, (${inner}))` };
    return { start: body.range[0], end: body.range[1], wrap: (inner) => `{ ${call(id, name)}; ${inner} }` };
}

export function instrument(code: string, path: string, probes: Probe[]): Instrumented {
    const result: Instrumented = { code, placed: [], missed: [] };
    if (probes.length === 0) return result;
    let tree: TSESTree.Program;
    try {
        tree = parse(code, { range: true, loc: true, jsx: !path.endsWith(".ts") });
    } catch (error) {
        for (const p of probes) result.missed.push({ id: p.id, why: `couldn't parse the file: ${(error as Error).message.split("\n")[0]}` });
        return result;
    }

    const edits: Edit[] = [];
    const found = new Set<string>();
    const place = (id: string, edit: Edit) => { edits.push(edit); found.add(id); };

    const parents = new Map<TSESTree.Node, TSESTree.Node>();
    /** The function a node is directly inside. */
    const enclosing = (node: TSESTree.Node) => {
        for (let p = parents.get(node); p; p = parents.get(p)) if (isFunction(p)) return p;
        return undefined;
    };
    /** Whether `fn` is the function declared on `line`: the line it starts on,
     *  or the line of the name it's given (`const f =`, a method's key). */
    const isTheFunction = (fn: TSESTree.Node | undefined, line: number) => {
        if (!fn) return false;
        if (fn.loc.start.line === line) return true;
        const holder = parents.get(fn);
        const named = holder && (holder.type === "VariableDeclarator" ? holder.id
            : holder.type === "MethodDefinition" || holder.type === "Property" || holder.type === "PropertyDefinition" ? holder.key
            : undefined);
        return named?.loc.start.line === line;
    };
    /** `let`/`var` probes, with the block they were declared in. */
    const reassignable: { probe: Probe; scope: TSESTree.Node }[] = [];
    walk(tree, parents, (node, parent) => {
        for (const p of probes) {
            if (p.kind === "decl" && node.type === "VariableDeclarator" && binds(node.id, p.name, p.line)) {
                const declaration = parent as TSESTree.VariableDeclaration;
                const holder = parents.get(declaration);
                if (holder && (holder.type === "ForOfStatement" || holder.type === "ForInStatement" || holder.type === "ForStatement") &&
                    (holder.type === "ForStatement" ? holder.init === declaration : holder.left === declaration)) {
                    // A loop variable: its value at the start of each pass.
                    place(p.id, atBodyStart(holder.body, p.id, p.name, false));
                } else {
                    // After the whole statement, so every declarator in it has run.
                    const statement = holder && (holder.type === "ExportNamedDeclaration") ? holder : declaration;
                    place(p.id, { start: statement.range[1], end: statement.range[1], wrap: () => `;${call(p.id, p.name)};` });
                    // `let` and `var` can change: their later values count too.
                    if (declaration.kind !== "const" && holder) reassignable.push({ probe: p, scope: holder });
                }
            }
            if (p.kind === "param" && isFunction(node) && node.params.some((param) => binds(param, p.name, p.line))) {
                if (node.body) place(p.id, atBodyStart(node.body, p.id, p.name, node.type === "ArrowFunctionExpression" && node.expression));
            }
            if (p.kind === "catch" && node.type === "CatchClause" && binds(node.param, p.name, p.line)) {
                place(p.id, atBodyStart(node.body, p.id, p.name, false));
            }
            if (p.kind === "return") {
                // Only the returns of the traced function: `p.line` is where it
                // is declared, and a nested function on the same line is not it.
                const lines = p.lines ?? [p.line];
                if (node.type === "ReturnStatement" && node.argument && lines.includes(node.loc.start.line) && isTheFunction(enclosing(node), p.line)) {
                    const arg = node.argument;
                    place(p.id, { start: arg.range[0], end: arg.range[1], wrap: (inner) => call(p.id, `(${inner})`) });
                }
                // An arrow that returns its expression: `(x) => x + 1`.
                if (node.type === "ArrowFunctionExpression" && node.expression && lines.includes(node.body.loc.start.line) && isTheFunction(node, p.line)) {
                    place(p.id, { start: node.body.range[0], end: node.body.range[1], wrap: (inner) => call(p.id, `(${inner})`) });
                }
            }
        }
    });

    // Every `x = …` / `x += …` to a probed `let` or `var` in its own scope: the
    // assignment's value is the new value. Not where an inner function or
    // block declares its own `x`, which is a different variable.
    for (const { probe, scope } of reassignable) {
        const shadows = (node: TSESTree.Node) =>
            (isFunction(node) && node.params.some((param) => leaves(param).some((id) => id.name === probe.name))) ||
            ((node.type === "BlockStatement" || node.type === "Program") && node.body.some((statement) =>
                statement.type === "VariableDeclaration" && statement.declarations.some((d) => leaves(d.id).some((id) => id.name === probe.name && id.loc.start.line !== probe.line))));
        walk(scope, new Map(), (node) => {
            if (node.type !== "AssignmentExpression" || node.left.type !== "Identifier" || node.left.name !== probe.name) return;
            for (let up = parents.get(node); up && up !== scope; up = parents.get(up)) if (shadows(up)) return;
            edits.push({ start: node.range[0], end: node.range[1], wrap: (inner) => call(probe.id, `(${inner})`) });
        });
    }

    for (const p of probes) {
        if (found.has(p.id)) result.placed.push(p.id);
        else result.missed.push({ id: p.id, why: `no ${p.kind === "return" ? "return" : "declaration"} of ${p.name} on line ${p.line}` });
    }
    result.code = applyEdits(code, edits);
    return result;
}

/**
 * Apply edits that may nest (`return xs.map((x) => x + 1)` with probes on both
 * the return and `x`) or share a range (two probes on one arrow body): an edit
 * wraps the text inside it with its inner edits already applied.
 */
export function applyEdits(code: string, edits: Edit[]): string {
    const sorted = [...edits].sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const inside = (outer: Edit, inner: Edit) =>
        outer.start !== outer.end && inner.start >= outer.start && inner.end <= outer.end &&
        !(inner.start === inner.end && (inner.start === outer.end || inner.start === outer.start));
    const render = (from: number, to: number, list: Edit[]): string => {
        let out = "", pos = from, i = 0;
        while (i < list.length) {
            const edit = list[i]!;
            let j = i + 1;
            while (j < list.length && inside(edit, list[j]!)) j++;
            out += code.slice(pos, edit.start) + edit.wrap(render(edit.start, edit.end, list.slice(i + 1, j)));
            pos = Math.max(pos, edit.end);
            i = j;
        }
        return out + code.slice(pos, to);
    };
    return render(0, code.length, sorted);
}
