/**
 * Control flow: loops, switch, blocks, `return` and `catch`.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Binding, Results, Scope } from "../../types";
import { opensScope, popScope, pushScope } from "../scope";
import { state } from "../state";
import { trace } from "../trace-hook";
import { collectPatternNames, walkVariables } from "../walk";

// Loops: walk the children in *source* order rather than the parser's.
//
// The generic recursion at the bottom of walkNode (walk.ts) iterates
// `Object.values(node)`, and typescript-estree emits a node's properties
// alphabetically — so `body` comes before `init`, `left`, `test` and
// `update`. The walker was therefore visiting a loop's body before the
// loop's own variable had been declared, and
// `for (let i = 0; i < 3; i++) { const b = i; }` dropped the use of `i`
// inside the body while still resolving the two in `i < 3` and `i++`
// (those are walked after `init`, so by then it exists). Naming the
// children explicitly is the same move VariableDeclaration and
// MethodDefinition already make to control their own traversal.
//
// Note this is *not* the hoisting gap: nothing here is used before it is
// declared in the source, only before the walker happened to reach it.
export function visitFor(node: TSESTree.ForStatement, results: Results, stack: Scope[]): void {
    const scoped = opensScope(node.init);
    if (scoped) pushScope("for", stack);
    if (node.init) walkVariables(node.init, results, stack);
    if (node.test) walkVariables(node.test, results, stack);
    if (node.update) walkVariables(node.update, results, stack);
    walkVariables(node.body, results, stack);
    if (scoped) popScope(results, stack);
}

// for (const x of xs) / for (const k in o) — `left` declares the loop
// variable and `right` is the iterable being read; both have to be walked
// before the body that uses them. `right` goes first, outside the loop's
// scope: in `for (const path of paths)` it is read before `path` exists.
export function visitForOf(node: TSESTree.ForInStatement | TSESTree.ForOfStatement, results: Results, stack: Scope[]): void {
    const scoped = opensScope(node.left);
    // `for (const x of xs)`: each x is an element of xs, so xs feeds x.
    // The names are made before `right` is walked, so it can feed them,
    // and only put in scope after — `right` is read outside the loop.
    const loopVars: Binding[] = [];
    if (node.type === "ForOfStatement" && scoped && node.left.type === "VariableDeclaration") {
        for (const decl of node.left.declarations) collectPatternNames(decl.id, loopVars, "variable", node.left.kind);
    }
    if (loopVars.length > 0) {
        const previous = state.currentFeedTargets;
        const previousInferred = state.currentFeedsInferred;
        state.currentFeedTargets = loopVars;
        state.currentFeedsInferred = false;
        walkVariables(node.right, results, stack);
        state.currentFeedTargets = previous;
        state.currentFeedsInferred = previousInferred;
        pushScope("for", stack);
        stack[stack.length - 1]!.declarations.push(...loopVars);
    } else {
        walkVariables(node.right, results, stack);
        if (scoped) pushScope("for", stack);
        walkVariables(node.left, results, stack);
    }
    walkVariables(node.body, results, stack);
    if (scoped) popScope(results, stack);
}

// switch (k) { case 1: const x = … } — the cases share one block of their
// own. Without a scope the `const` landed in the enclosing one and, once
// uses resolve against finished scopes, captured an outer `x` read before
// the switch. The discriminant is read outside it, like a for-of's `right`.
// A class's `static { }` block is the same story: a block that is not a
// BlockStatement.
export function visitSwitch(node: TSESTree.SwitchStatement, results: Results, stack: Scope[]): void {
    walkVariables(node.discriminant, results, stack);
    pushScope("switch", stack);
    for (const switchCase of node.cases) walkVariables(switchCase, results, stack);
    popScope(results, stack);
}

export function visitStaticBlock(node: TSESTree.StaticBlock, results: Results, stack: Scope[]): void {
    pushScope("static", stack);
    for (const statement of node.body) walkVariables(statement, results, stack);
    popScope(results, stack);
}

export function visitReturn(node: TSESTree.ReturnStatement, results: Results, stack: Scope[]): void {
    const previous = state.inReturnStatement;
    state.inReturnStatement = true;
    // node.argument contains the expression (x + y, {a, b}, c, etc.)
    // that is returned

    // Since there can also be empty returns: add a conditional that
    // triggers walkVariables only if node.argument exists
    // If it is an empty return statement, we don't need to walk it. 

    // `(): H => { return (c) => … }` — what's returned is an H.
    if (node.argument && (node.argument.type === "ArrowFunctionExpression" || node.argument.type === "FunctionExpression")) {
        const fnScope = [...stack].reverse().find((scope) => scope.fnReturnType !== undefined);
        if (fnScope?.fnReturnType) state.functionTypeOf.set(node.argument, fnScope.fnReturnType);
    }
    if (node.argument)
        walkVariables(node.argument, results, stack);

    state.inReturnStatement = previous;
}

export function enterBlock(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    trace("scope", "enter block { } — names declared inside are invisible once it closes", 1);
    // Push a new stack but there is no declarations
    stack.push({
        name: "block",
        declarations: [],
        savedFeedTargets: state.currentFeedTargets,
        savedFeedsInferred: state.currentFeedsInferred,
        savedFunction: state.currentFunction,
    })
}

// try {} catch (err) {} — the catch param (optional since ES2019)
// The catch param is scoped to its clause. In the enclosing block it was
// visible before the `try` too — harmless while every use resolved as the
// walk reached it, wrong once uses resolve against the finished block.
export function visitCatch(node: TSESTree.CatchClause, results: Results, stack: Scope[]): void {
    pushScope("catch", stack);
    if (node.param) collectPatternNames(node.param, stack[stack.length - 1]!.declarations, "catch");
    // The names are declarations, but a destructured param can hold
    // expressions too: `catch ({ message = fallback })` reads `fallback`.
    // The names themselves resolve to their own declarations and drop out.
    if (node.param) walkVariables(node.param, results, stack);
    walkVariables(node.body, results, stack);
    popScope(results, stack);
}

export function leaveBlock(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    trace("scope", "leave block — its declarations move into the results list", -1);
    const closing = stack[stack.length - 1]!;
    state.currentFeedTargets = closing.savedFeedTargets;
    state.currentFeedsInferred = closing.savedFeedsInferred ?? false;
    state.currentFunction = closing.savedFunction;
    results.declarations.push(...closing.declarations);
    stack.pop();
}
