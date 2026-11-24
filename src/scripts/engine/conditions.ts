/**
 * Conditions: the `if`s, `&&`s and early returns a flow happens under.
 */
import type { Guard } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { state } from "./state";


/** Guards kept per use — the innermost few say what matters, and a long run of
 *  early exits would otherwise copy itself onto every use after it. */
const MAX_GUARDS = 3;

const isFunctionNode = (node: TSESTree.Node) =>
    node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

/** The statement leaves its block: `return`, `throw`, `continue`, `break`, or
 *  a block that ends in one. */
function exits(statement: TSESTree.Node): boolean {
    switch (statement.type) {
        case "ReturnStatement": case "ThrowStatement": case "ContinueStatement": case "BreakStatement":
            return true;
        case "BlockStatement": {
            const last = statement.body[statement.body.length - 1];
            return last !== undefined && exits(last);
        }
        default:
            return false;
    }
}

/**
 * The conditions the node at the top of `ancestors` runs under, innermost
 * first, stopping at the enclosing function — what's outside it decides when
 * the function exists, not when this line runs. See `Use.when`.
 */
export function conditionsHere(): Guard[] {
    const guards: Guard[] = [];
    const add = (test: TSESTree.Node, not?: boolean) => {
        guards.push(not ? { range: [test.range[0], test.range[1]], not: true } : { range: [test.range[0], test.range[1]] });
    };
    for (let i = state.ancestors.length - 1; i > 0 && guards.length < MAX_GUARDS; i--) {
        const child = state.ancestors[i]!;
        const parent = state.ancestors[i - 1]!;
        if (isFunctionNode(parent)) break;
        switch (parent.type) {
            case "IfStatement":
            case "ConditionalExpression":
                if (parent.consequent === child) add(parent.test);
                else if (parent.alternate === child) add(parent.test, true);
                break;
            case "LogicalExpression":
                if (parent.right === child && parent.operator === "&&") add(parent.left);
                else if (parent.right === child && parent.operator === "||") add(parent.left, true);
                break;
            case "BlockStatement":
            case "SwitchCase": {
                // `if (x) return;` before this statement: it runs only when x is false.
                const body: TSESTree.Node[] = parent.type === "BlockStatement" ? parent.body : parent.consequent;
                const at = body.indexOf(child);
                for (let j = at - 1; j >= 0 && guards.length < MAX_GUARDS; j--) {
                    const earlier = body[j]!;
                    if (earlier.type === "IfStatement" && !earlier.alternate && exits(earlier.consequent)) add(earlier.test, true);
                }
                break;
            }
        }
    }
    return guards;
}
