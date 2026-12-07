/**
 * How a use is used: what the code does with the value at that spot. See
 * `UseHow` in types.ts for the shape and examples.
 *
 * Read from `state.ancestors`, the path from the file down to the use, so it
 * costs a short walk up that path per use. Two parts, in order:
 *
 *   1. the chain: property reads and calls applied to the value itself
 *      (`email.trim().toLowerCase()` → `.trim()`, `.toLowerCase()`);
 *   2. the role: what the node above the chain does with the result.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { UseHow, UseRole } from "../types";
import { state } from "./state";

/** Longest chain kept. Longer chains are fluent builders; the start says enough. */
const MAX_CHAIN = 6;
/** Longest piece of source text kept in a chain step or a detail. */
const MAX_TEXT = 40;

const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", ">", "<=", ">=", "instanceof", "in"]);

/** Wrappers that don't change the value: `x!`, `x as T`, `x satisfies T`,
 *  `<T>x`, and the node that wraps an optional chain (`a?.b`). */
const TRANSPARENT = new Set([
    "ChainExpression", "TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion",
]);

/**
 * How the value at `node` is used, or undefined when nothing can be said.
 *
 * `node` is normally on top of `state.ancestors`. A field use (`o.x`,
 * `this.x`) is recorded from its MemberExpression, with the property
 * identifier as `node`; then the member expression is the value.
 */
export function howUsed(node: TSESTree.Node): UseHow | undefined {
    const path = state.ancestors;
    let i = path.length - 1;
    const top = path[i];
    if (top !== node && !(top?.type === "MemberExpression" && top.property === node)) return undefined;

    let current: TSESTree.Node = top;
    const chain: string[] = [];
    const done = (role: UseRole, detail?: string): UseHow | undefined => {
        if (role === "other" && chain.length === 0) return undefined;
        const how: UseHow = { role };
        if (chain.length > 0) how.chain = chain.slice(0, MAX_CHAIN);
        if (detail !== undefined) how.detail = short(detail);
        return how;
    };

    for (i--; i >= 0; i--) {
        const parent = path[i]!;
        if (TRANSPARENT.has(parent.type)) { current = parent; continue; }

        switch (parent.type) {
            case "AwaitExpression":
                chain.push("await");
                current = parent;
                continue;

            case "MemberExpression": {
                if (parent.object !== current) return done("key", text(parent.object));
                const step = parent.computed ? "[]" : `.${text(parent.property)}`;
                // `x.trim()`: the member and its call are one step.
                const call = path[i - 1];
                if (call?.type === "CallExpression" && call.callee === parent) {
                    chain.push(`${step}(${args(call.arguments)})`);
                    current = call;
                    i--;
                    continue;
                }
                chain.push(step);
                current = parent;
                continue;
            }

            case "CallExpression":
                // The walker visits a method call's receiver straight from the
                // call, skipping the callee: `x.trim()` arrives here from `x`.
                if (parent.callee.type === "MemberExpression" && unwrap(parent.callee.object) === unwrap(current)) {
                    const step = parent.callee.computed ? "[]" : `.${text(parent.callee.property)}`;
                    chain.push(`${step}(${args(parent.arguments)})`);
                    current = parent;
                    continue;
                }
                if (parent.callee === current) {
                    chain.push(`(${args(parent.arguments)})`);
                    current = parent;
                    continue;
                }
                return done("passed", text(parent.callee));

            case "NewExpression":
                return done("passed", `new ${text(parent.callee)}`);

            case "ConditionalExpression":
                if (parent.test === current) return done("checked");
                // Either branch is the value of the whole expression.
                current = parent;
                continue;

            case "IfStatement": case "WhileStatement": case "DoWhileStatement": case "ForStatement":
                return done(parent.test === current ? "checked" : "other");

            case "LogicalExpression":
                if (parent.operator === "??") {
                    return parent.left === current ? done("defaulted", `?? ${text(parent.right)}`) : done("other");
                }
                return done("checked", parent.operator);

            case "UnaryExpression":
                if (parent.operator === "!" || parent.operator === "typeof") return done("checked", parent.operator);
                if (parent.operator === "delete") return written(parent.operator);
                if (parent.operator === "void") return done("other");
                return done("computed", parent.operator);

            case "BinaryExpression": {
                const other = parent.left === current ? parent.right : parent.left;
                const role = COMPARISONS.has(parent.operator) ? "compared" : "computed";
                return done(role, `${parent.operator} ${text(other)}`);
            }

            case "SwitchStatement":
                return done(parent.discriminant === current ? "compared" : "other", "switch");

            case "SwitchCase":
                return done(parent.test === current ? "compared" : "other", "case");

            case "AssignmentExpression":
                if (parent.left === current) return written(parent.operator);
                return done("stored", text(parent.left));

            case "UpdateExpression":
                return written(parent.operator);

            case "VariableDeclaration": {
                // The walker visits each initializer straight from here.
                const declarator = parent.declarations.find((d) => d.init === current);
                return declarator ? done("stored", text(declarator.id)) : done("other");
            }

            case "VariableDeclarator":
                return done(parent.init === current ? "stored" : "other", parent.init === current ? text(parent.id) : undefined);

            case "ReturnStatement":
                return done("returned");

            case "ArrowFunctionExpression":
                return done(parent.body === current ? "returned" : "other");

            case "ThrowStatement":
                return done("thrown");

            case "Property":
                if (parent.value !== current) return done(parent.computed && parent.key === current ? "key" : "other");
                return done("placed", `{ ${parent.computed ? "[]" : text(parent.key)} }`);

            case "ArrayExpression":
                return done("placed", "[]");

            case "SpreadElement": case "JSXSpreadAttribute":
                return done("spread");

            case "ForOfStatement": case "ForInStatement":
                return done(parent.right === current ? "iterated" : "other");

            case "TemplateLiteral":
                return done("formatted");

            case "JSXExpressionContainer": {
                const attribute = path[i - 1];
                return done("rendered", attribute?.type === "JSXAttribute" ? text(attribute.name) : undefined);
            }

            case "ExpressionStatement":
                return done("statement");

            default:
                return done("other");
        }
    }
    return done("other");

    /** The value's property was written (`x.k = …`, `x.n++`, `delete x.k`):
     *  the last read in the chain is the property, not part of the chain. An
     *  empty chain means the variable itself was written. */
    function written(operator: string): UseHow | undefined {
        const last = chain[chain.length - 1];
        if (last === undefined) return done("reassigned", operator === "=" ? undefined : operator);
        if (last.endsWith(")")) return done("other");
        chain.pop();
        return done("changed", operator === "=" ? last : `${last} ${operator}`);
    }
}

/** The node under any wrappers that don't change the value. */
function unwrap(node: TSESTree.Node): TSESTree.Node {
    while (TRANSPARENT.has(node.type)) node = (node as TSESTree.TSAsExpression).expression;
    return node;
}

/** Arguments as short text: `","`, `name`, `…`. */
function args(list: TSESTree.CallExpressionArgument[]): string {
    return short(list.map(text).join(", "));
}

/**
 * Short source text for an expression, rebuilt from the tree, since the
 * engine doesn't keep the file's text: literals as written, names, simple
 * member chains. Anything else is `…`.
 */
function text(node: TSESTree.Node): string {
    switch (node.type) {
        case "Literal":
            return short(node.raw);
        case "Identifier": case "PrivateIdentifier":
            return node.type === "PrivateIdentifier" ? `#${node.name}` : node.name;
        case "ThisExpression":
            return "this";
        case "TemplateLiteral":
            return node.expressions.length === 0 ? short(`\`${node.quasis[0]?.value.raw ?? ""}\``) : "`…`";
        case "MemberExpression": {
            const object = text(node.object);
            // `a.split(",").includes` → `.includes`: the end says which method.
            if (object === "…" && !node.computed) return `.${text(node.property)}`;
            return short(node.computed ? `${object}[${text(node.property)}]` : `${object}.${text(node.property)}`);
        }
        case "ChainExpression": case "TSNonNullExpression": case "TSAsExpression":
            return text(node.expression);
        case "JSXIdentifier":
            return node.name;
        case "UnaryExpression":
            return node.argument.type === "Literal" ? `${node.operator}${text(node.argument)}` : "…";
        case "ArrowFunctionExpression": case "FunctionExpression":
            return "fn";
        default:
            return "…";
    }
}

function short(value: string): string {
    return value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT - 1)}…`;
}
