/**
 * Scopes: the chain of visible names, looking a name up, opening and closing
 * a scope, and making a new binding.
 */
import type { Binding, Kind, Results, Scope } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { state } from "./state";


export function chainOf(stack: Scope[]): Scope[] {
    const top = stack[stack.length - 1];
    if (state.chainCache && state.chainCache.length === stack.length && state.chainCache.top === top) return state.chainCache.chain;
    state.chainCache = { length: stack.length, top, chain: [...stack] };
    return state.chainCache.chain;
}

/** A stand-in feed target with a negative start, rewritten after the walk. */
export function placeholder(name: string, call?: number): Binding {
    const target: Binding = {
        name, kind: "param", varType: "N/A",
        file: state.currentFile, start: -(++state.placeholderCount), line: 0, role: "declaration", uses: [],
    };
    if (call !== undefined) target.call = call;
    return target;
}


/** Innermost-scope-outward lookup of `name` or undefined if there is nothing binding to it */
export function lookup(name: string, chain: Scope[]): Binding | undefined {
    for (let i = chain.length - 1; i >= 0; i--) {
        // Methods are never in here (see `methodBindings`), so a bare name
        // can't find one.
        const found = chain[i]?.declarations.find(d => d.name === name);
        if (found) return found;
    }

    return undefined;
}

// Build a Binding from an Identifier-like node (something with a `.name`).
// varType is the declaration keyword (var/let/const) for variables, and ""
// for binding kinds where it doesn't apply (params, functions, ...).
export function makeBinding(
    idNode: any,
    role: Binding["role"],
    kind: Kind,
    varType = "",
): Binding {
    return {
        name: idNode.name ?? String(idNode.value),
        line: idNode.loc?.start.line ?? -1,
        start: idNode.range?.[0] ?? -1,
        varType,
        file: state.currentFile,
        kind,
        role,
        uses: [],
    };
}

/**
 * A `let`/`const` loop variable belongs to the loop, not to the block around it.
 * Putting it in the enclosing block was harmless while every use resolved the
 * moment the walk reached it. Once uses resolve against finished scopes (gap 8),
 * `f(path); for (const path of paths) {}` would read the loop's `path` — so the
 * loop gets a scope. `var` is not block-scoped, so it keeps its old home.
 */
export function opensScope(declaration: TSESTree.Node | null | undefined): boolean {
    return declaration?.type === "VariableDeclaration" && declaration.kind !== "var";
}

/** A scope that only holds declarations: flow targets and the current function
 *  pass straight through it. */
export function pushScope(name: string, stack: Scope[]): void {
    stack.push({ name, declarations: [], savedFeedTargets: state.currentFeedTargets, savedFunction: state.currentFunction });
}

export function popScope(results: Results, stack: Scope[]): void {
    results.declarations.push(...stack.pop()!.declarations);
}
