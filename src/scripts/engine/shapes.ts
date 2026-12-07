/**
 * Flow shapes: whether what arrives is the value itself (same), a part of it,
 * the value stored inside something (contained), a call's result, or something
 * computed from it, and the expression that changes it.
 */
import type { Binding, FlowShape } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { fieldNameOf } from "./classes";
import { type Feed, state } from "./state";
import { feedOf } from "./uses";


const SHAPE_ORDER: FlowShape[] = ["same", "part", "contained", "result", "computed"];

/** The stronger of two shapes: nested changes keep the strongest. */
export function strongerShape(a: FlowShape | undefined, b: FlowShape | undefined): FlowShape {
    return SHAPE_ORDER[Math.max(SHAPE_ORDER.indexOf(a ?? "same"), SHAPE_ORDER.indexOf(b ?? "same"))]!;
}

/** How a read reaches the place it lands. See `flowHere`. */
type Landing = { shape: FlowShape; into?: string; from?: string; change?: [number, number]; atItems?: boolean };

/** A non-computed property key's name. */
function keyName(prop: TSESTree.Property): string | undefined {
    if (prop.computed) return undefined;
    if (prop.key.type === "Identifier") return prop.key.name;
    if (prop.key.type === "Literal") return String(prop.key.value);
    return undefined;
}

/**
 * What the value read at the top of `ancestors` becomes by the time it reaches
 * the place it flows into — read from the syntax between them. Walks up from
 * the read to the nearest point where flow lands (an argument, a declarator's
 * initialiser, an assignment's right side, a return, a field initialiser).
 * `start` is the shape at the read itself: `result` for a method name, whose
 * value is the call's.
 *
 * Besides the shape: `from`, the property a `part` takes (`share.id`); `into`,
 * the outermost object's property a `contained` value sits under
 * (`{ body: data }`) — lost through arrays, spreads and anything else, rather
 * than guessed; and `change`, the expression that lands, when it computes
 * something new (step 3: shown in traces).
 */
function flowHere(start: FlowShape = "same", itemsOf?: TSESTree.Node): Landing {
    let shape = start;
    let candidate: string | undefined;   // key of the property just crossed
    let into: string | undefined;        // key under the outermost object crossed
    const leaf = state.ancestors[state.ancestors.length - 1];
    const leafParent = state.ancestors[state.ancestors.length - 2];
    const leafGrand = state.ancestors[state.ancestors.length - 3];
    const from = leafParent?.type === "MemberExpression" && leafParent.object === leaf && !leafParent.computed &&
        !(leafGrand?.type === "CallExpression" && leafGrand.callee === leafParent)
        ? fieldNameOf(leafParent.property)
        : undefined;

    const landing = (child: TSESTree.Node, final: FlowShape): Landing => {
        const out: Landing = { shape: final };
        if (final === "part" && from !== undefined) out.from = from;
        if (final === "contained" && into !== undefined) out.into = into;
        if (final === "computed" || final === "result") out.change = [child.range[0], child.range[1]];
        return out;
    };

    for (let i = state.ancestors.length - 1; i > 0; i--) {
        const child = state.ancestors[i]!;
        const parent = state.ancestors[i - 1]!;
        switch (parent.type) {
            // Where flow lands: stop.
            case "CallExpression":
            case "NewExpression":
                if (parent.callee === child) {
                    shape = strongerShape(shape, "result");
                    into = undefined;
                    break;
                }
                // `x.m()`'s receiver, walked straight from the call: the call
                // computes something from it.
                if (parent.callee.type === "MemberExpression" && parent.callee.object === child) {
                    // `xs.map((x) => …)`, asked from `itemFeeds`: an item of xs lands in x.
                    if (parent === itemsOf) return { ...landing(child, strongerShape(shape, "part")), atItems: true };
                    return landing(parent, strongerShape(shape, "computed"));
                }
                // An argument — or, walked straight from the call, the value of
                // one property of an object-literal argument (gap 26).
                return landing(child, shape);
            // The walker visits a declarator's initialiser straight from the
            // declaration, so the declarator itself isn't on the stack.
            case "VariableDeclaration":
            case "VariableDeclarator":
            case "PropertyDefinition":
            case "ReturnStatement":
            case "ExportDefaultDeclaration":
            case "AssignmentPattern":
            case "ArrowFunctionExpression":
                return landing(child, shape);
            case "AssignmentExpression":
                if (parent.right === child) return landing(child, shape);
                return landing(parent, strongerShape(shape, "computed"));
            // The same value, passed along.
            case "AwaitExpression":
            case "TSNonNullExpression":
            case "TSAsExpression":
            case "TSSatisfiesExpression":
            case "TSTypeAssertion":
            case "ChainExpression":
            case "LogicalExpression":
                break;
            case "ConditionalExpression":
                if (parent.test === child) return landing(parent, strongerShape(shape, "computed"));
                break;
            case "SequenceExpression":
                if (parent.expressions[parent.expressions.length - 1] !== child) {
                    return landing(parent, strongerShape(shape, "computed"));
                }
                break;
            case "MemberExpression": {
                if (parent.object !== child) return landing(parent, strongerShape(shape, "computed"));
                // `x.m()` is the method's result; `x.p` is a part of x.
                const grand = state.ancestors[i - 2];
                const called = grand?.type === "CallExpression" && grand.callee === parent;
                shape = strongerShape(shape, called ? "computed" : "part");
                into = undefined;
                break;
            }
            // Inside an object or array. Gap 26 splits an object-literal
            // argument by property, so there the property's value lands itself.
            case "Property": {
                const object = state.ancestors[i - 2];
                const call = state.ancestors[i - 3];
                const isArgPiece = object?.type === "ObjectExpression" && !parent.computed && parent.value === child &&
                    (call?.type === "CallExpression" || call?.type === "NewExpression") &&
                    (call.arguments as TSESTree.Node[]).includes(object);
                if (isArgPiece) return landing(child, shape);
                candidate = parent.value === child ? keyName(parent) : undefined;
                shape = strongerShape(shape, "contained");
                break;
            }
            case "ObjectExpression":
                // The outermost object's property is the one that counts.
                into = candidate;
                candidate = undefined;
                shape = strongerShape(shape, "contained");
                break;
            case "ArrayExpression":
            case "SpreadElement":
                into = undefined;
                candidate = undefined;
                shape = strongerShape(shape, "contained");
                break;
            // `for (const x of xs)`: x is one element of xs.
            case "ForOfStatement":
                if (parent.right === child) return landing(child, strongerShape(shape, "part"));
                return landing(parent, strongerShape(shape, "computed"));
            default:
                return landing(parent, strongerShape(shape, "computed"));
        }
    }
    return landing(state.ancestors[0]!, shape);
}

/**
 * `xs.map((x) => …)`, `xs.filter(…)`, `xs.forEach(…)` and the rest of
 * `ITEM_PARAMS`: each item of xs lands in the callback's parameter, as it does
 * in `for (const x of xs)`. For the value being read now, one feed per
 * parameter of every such call whose receiver it lands as; none otherwise.
 *
 * Proven, not inferred, although the method itself never resolves: the
 * callback is written right there, and these names mean "call this with each
 * item" on arrays, sets, maps and the usual array-likes.
 */
export function itemFeeds(): Feed[] {
    const out: Feed[] = [];
    for (const { call, targets } of state.itemCalls) {
        const land = flowHere("same", call);
        if (!land.atItems) continue;
        for (const target of targets) {
            const fed = feedOf(target, false);
            fed.shape = land.shape;
            if (land.from !== undefined) fed.from = land.from;
            out.push(fed);
        }
    }
    return out;
}

/** Back-compat for callers that only want the shape. */
function shapeHere(start: FlowShape = "same"): FlowShape {
    return flowHere(start).shape;
}

/** `fed`, its shape combined with `outer` — the stronger of the two. */
export function withShape<T extends { shape?: FlowShape }>(fed: T, outer: FlowShape | undefined): T {
    // A placeholder's own landing (`f(share.id)` takes `.id`) carries over to
    // the parameter its answer names, unless the answer already says.
    const shape = strongerShape(fed.shape, outer);
    if (shape === "same") {
        if (fed.shape === undefined) return fed;
        const { shape: _drop, ...rest } = fed;
        return rest as T;
    }
    return { ...fed, shape };
}

/** `e` with the property and change its placeholder `fed` recorded, unless
 *  `e` has its own. */
export function carryLanding<T extends { into?: string; from?: string; change?: [number, number] }>(e: T, fed: T): T {
    const out = { ...e };
    if (out.into === undefined && fed.into !== undefined) out.into = fed.into;
    if (out.from === undefined && fed.from !== undefined) out.from = fed.from;
    if (out.change === undefined && fed.change !== undefined) out.change = fed.change;
    return out;
}

/** What comes out of a call Vena can't see is its result, computed from
 *  what went in — never the value itself. */
export function throughUnknownCall(fed: Feed): Feed {
    return { ...fed, shape: "computed" };
}

/** A parameter feed with how the argument arrives there (argLanding). */
export function landed<T extends Feed>(fed: T, how: { shape?: FlowShape; into?: string; from?: string }): T {
    const out = withShape(fed, how.shape);
    if (how.into !== undefined) out.into = how.into;
    if (how.from !== undefined) out.from = how.from;
    return out;
}

/** A feed for `target` from the read being walked, with its shape. */
export function stampedFeed(target: Binding, start?: FlowShape): Feed {
    const fed = feedOf(target, state.currentFeedsInferred);
    const land = flowHere(start);
    // `const { a } = o`: each name takes one property of the initialiser.
    const destructured = land.shape === "same" && state.ancestors[state.ancestors.length - 2]?.type === "VariableDeclaration"
        ? state.declaratorKeys.get(target.start)
        : undefined;
    if (destructured !== undefined) {
        fed.shape = "part";
        fed.from = destructured;
        return fed;
    }
    if (land.shape !== "same") fed.shape = land.shape;
    if (land.into !== undefined) fed.into = land.into;
    if (land.from !== undefined) fed.from = land.from;
    if (land.change) fed.change = land.change;
    return fed;
}
