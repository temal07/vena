/**
 * Flow shapes: whether what arrives is the value itself (same), a part of it,
 * the value stored inside something (contained), a call's result, or something
 * computed from it, and the expression that changes it.
 */
import type { Binding, FlowShape, Use } from "../types";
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
type Landing = { shape: FlowShape; into?: string; from?: string; fromPath?: string; change?: [number, number]; atItems?: boolean; unwrapped?: FlowShape; unwrappedFrom?: string; unwrappedFromPath?: string; inner?: string; under?: string; wholeResult?: boolean; atDeclarator?: boolean; atReturn?: boolean };

/**
 * The properties read in a row from the value at the top of `ancestors`,
 * joined with dots, when there is more than one: `process.env.ADMIN_EMAILS`
 * gives `env.ADMIN_EMAILS`. Stops at a method (`x.a.b()` gives only `a`), a
 * computed key, or anything that isn't a property read; `x!.a` reads through.
 */
function fieldPath(): string | undefined {
    const fields: string[] = [];
    let node = state.ancestors[state.ancestors.length - 1];
    for (let i = state.ancestors.length - 2; i >= 0 && node; i--) {
        const parent = state.ancestors[i]!;
        if (parent.type === "TSNonNullExpression" && parent.expression === node) { node = parent; continue; }
        if (parent.type !== "MemberExpression" || parent.object !== node || parent.computed) break;
        const above = state.ancestors[i - 1];
        if (above?.type === "CallExpression" && above.callee === parent) break;
        const name = fieldNameOf(parent.property);
        if (name === undefined) break;
        fields.push(name);
        node = parent;
    }
    return fields.length > 1 ? fields.join(".") : undefined;
}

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
/** Wrappers that hand their operand on unchanged. */
const PASS_ALONG = new Set(["AwaitExpression", "TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ChainExpression"]);

function flowHere(start: FlowShape = "same", itemsOf?: TSESTree.Node): Landing {
    let shape = start;
    let candidate: string | undefined;   // key of the property just crossed
    let into: string | undefined;        // key under the outermost object crossed
    // The shape before the one object literal crossed, while only one has
    // been: what taking `into` back out of it gives (`const { k } = { k: x }`).
    let beforeKey: FlowShape | undefined;
    let unwrapped: FlowShape | undefined;
    let wraps = 0;
    let inner: string | undefined;       // key under the object inside the outermost
    // Standing on one call's whole result: its callee crossed, and nothing
    // since but `await`, `!` and casts. `f(x).b` then reads `.b` of it.
    let calls = 0;
    let pure = false;
    let resultFrom: string | undefined;
    const leaf = state.ancestors[state.ancestors.length - 1];
    const leafParent = state.ancestors[state.ancestors.length - 2];
    const leafGrand = state.ancestors[state.ancestors.length - 3];
    const from = leafParent?.type === "MemberExpression" && leafParent.object === leaf && !leafParent.computed &&
        !(leafGrand?.type === "CallExpression" && leafGrand.callee === leafParent)
        ? fieldNameOf(leafParent.property)
        : undefined;
    const fromPath = from !== undefined ? fieldPath() : undefined;

    const landing = (child: TSESTree.Node, final: FlowShape): Landing => {
        const out: Landing = { shape: final };
        // The outermost object's property, whatever the shape: `{ a: f(x) }`
        // still holds f's result under `.a`.
        if (into !== undefined) out.under = into;
        if (final === "part" && from !== undefined) {
            out.from = from;
            if (fromPath !== undefined) out.fromPath = fromPath;
        }
        if (final === "contained" && into !== undefined) {
            out.into = into;
            if (unwrapped !== undefined) {
                out.unwrapped = unwrapped;
                // `{ k: o.id }`: taken back out, it is still `.id` of o.
                if (unwrapped === "part" && from !== undefined) {
                    out.unwrappedFrom = from;
                    if (fromPath !== undefined) out.unwrappedFromPath = fromPath;
                }
            }
            if (inner !== undefined) out.inner = inner;
        }
        if (final === "result") {
            if (resultFrom !== undefined) out.from = resultFrom;
        }
        if (final === "computed" || final === "result") out.change = [child.range[0], child.range[1]];
        return out;
    };

    for (let i = state.ancestors.length - 1; i > 0; i--) {
        const child = state.ancestors[i]!;
        const parent = state.ancestors[i - 1]!;
        const wasPure: boolean = pure;
        // Anything that isn't a landing or one of the cases below ends it.
        if (!(parent.type === "CallExpression" && parent.callee === child)) pure = false;
        switch (parent.type) {
            // Where flow lands: stop.
            case "CallExpression":
            case "NewExpression":
                if (parent.callee === child) {
                    shape = strongerShape(shape, "result");
                    into = undefined;
                    unwrapped = undefined;
                    calls++;
                    pure = calls === 1;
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
                // `const { b } = f(x)`: the declarator gets f's whole result.
                if (wasPure && shape === "result") return { ...landing(child, shape), wholeResult: true, atDeclarator: true };
                return { ...landing(child, shape), atDeclarator: true };
            // What a `return` (or an arrow's expression body) hands back.
            case "ReturnStatement":
            case "ArrowFunctionExpression":
                return { ...landing(child, shape), atReturn: true };
            case "PropertyDefinition":
            case "ExportDefaultDeclaration":
            case "AssignmentPattern":
                return landing(child, shape);
            case "AssignmentExpression":
                if (parent.right === child) {
                    // `return (c ||= v)`: the assignment's value is v, and the
                    // return hands that back too.
                    let j = i - 2;
                    while (j >= 0 && PASS_ALONG.has(state.ancestors[j]!.type)) j--;
                    const above = state.ancestors[j]?.type;
                    const atReturn = above === "ReturnStatement" || above === "ArrowFunctionExpression";
                    return atReturn ? { ...landing(child, shape), atReturn } : landing(child, shape);
                }
                return landing(parent, strongerShape(shape, "computed"));
            // The same value, passed along.
            case "AwaitExpression":
            case "TSNonNullExpression":
            case "TSAsExpression":
            case "TSSatisfiesExpression":
            case "TSTypeAssertion":
            case "ChainExpression":
                pure = wasPure;
                break;
            // `f(x) ?? {}`: still f's result, when there is one.
            case "LogicalExpression":
                pure = wasPure;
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
                // `f(x).b`: one property of the result, not all of it.
                if (wasPure && !called && !parent.computed) resultFrom = fieldNameOf(parent.property);
                shape = strongerShape(shape, called ? "computed" : "part");
                into = undefined;
                unwrapped = undefined;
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
                beforeKey = shape;
                shape = strongerShape(shape, "contained");
                break;
            }
            case "ObjectExpression":
                // The outermost object's property is the one that counts.
                inner = into;
                into = candidate;
                wraps++;
                unwrapped = wraps === 1 && candidate !== undefined ? beforeKey : undefined;
                candidate = undefined;
                shape = strongerShape(shape, "contained");
                break;
            case "ArrayExpression":
            case "SpreadElement":
                into = undefined;
                candidate = undefined;
                wraps++;
                unwrapped = undefined;
                inner = undefined;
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
            if (land.fromPath !== undefined) fed.fromPath = land.fromPath;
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
export function carryLanding<T extends { into?: string; from?: string; fromPath?: string; change?: [number, number] }>(e: T, fed: T): T {
    const out = { ...e };
    if (out.into === undefined && fed.into !== undefined) out.into = fed.into;
    if (out.from === undefined && fed.from !== undefined) {
        out.from = fed.from;
        if (fed.fromPath !== undefined) out.fromPath = fed.fromPath;
    }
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
    if (how.from !== undefined) {
        // A destructured parameter's key replaces the argument's own path.
        out.from = how.from;
        delete out.fromPath;
    }
    return out;
}

/**
 * A feed for `target` from the read being walked, with its shape — or none,
 * when the read never reaches it: `const { j } = { k: x }` takes `.j`, and x
 * sits under `.k`.
 */
export function stampedFeed(target: Binding, start?: FlowShape): Feed | undefined {
    const fed = feedOf(target, state.currentFeedsInferred);
    const land = flowHere(start);
    // `const { k } = { k: x }`: the name takes one property of the object the
    // read sits in. Another property's name gets nothing; the same one gets
    // x as it was before it went in.
    const takes = state.declaratorKeys.get(target.start);
    // `const { b } = f(x)`: b is `.b` of f's result.
    if (takes !== undefined && land.wholeResult) {
        fed.shape = "result";
        fed.from = takes;
        if (land.change) fed.change = land.change;
        return fed;
    }
    if (takes !== undefined && land.shape === "contained" && land.into !== undefined) {
        if (takes !== land.into) return undefined;
        if (land.unwrapped !== undefined) {
            if (land.unwrapped !== "same") fed.shape = land.unwrapped;
            if (land.unwrappedFrom !== undefined) fed.from = land.unwrappedFrom;
            if (land.unwrappedFromPath !== undefined) fed.fromPath = land.unwrappedFromPath;
            if (land.change) fed.change = land.change;
            return fed;
        }
        // `const { k } = { k: { x: v } }`: k holds what was inside `.k`.
        fed.shape = "contained";
        if (land.inner !== undefined) fed.into = land.inner;
        return fed;
    }
    // `const { a } = o`: each name takes one property of the initialiser.
    // Also past `||`, `??`, `await` and casts: `const { a } = o || {}`.
    const destructured = land.shape === "same" && land.atDeclarator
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
    if (land.fromPath !== undefined) fed.fromPath = land.fromPath;
    if (land.change) fed.change = land.change;
    return fed;
}

/** `stampedFeed` for each target; undefined when none is reached. */
export function stampedFeeds(targets: Binding[], start?: FlowShape): Feed[] | undefined {
    const out = targets.flatMap(t => stampedFeed(t, start) ?? []);
    return out.length > 0 ? out : undefined;
}

/**
 * Inside a `return`, note on `use` how the result holds the value being read:
 * `returnInto` for `return { a: x }` (the result holds x under `.a`), and
 * `returnFrom` for `return x.a` (the result is `.a` of x, not all of x).
 */
export function markReturn(use: Use, start?: FlowShape): void {
    if (!state.inReturnStatement) return;
    const land = flowHere(start);
    // Only what lands at the return itself: in `return f(o.a)` the result is
    // f's, not `.a` of o.
    if (!land.atReturn) return;
    if (land.under !== undefined) use.returnInto = land.under;
    if (land.shape === "part" && land.from !== undefined) use.returnFrom = land.from;
}
