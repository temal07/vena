/**
 * Flow shapes: whether what arrives is the value itself (same), a part of it,
 * the value stored inside something (contained), a call's result, or something
 * computed from it, and the expression that changes it.
 */
import type { Binding, FlowShape, ReturnWay, Use } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { fieldNameOf } from "./classes";
import { type Feed, state } from "./state";
import { feedOf } from "./uses";
import { pathOfKeys } from "./paths";


const SHAPE_ORDER: FlowShape[] = ["same", "part", "contained", "result", "computed"];

/** The stronger of two shapes: nested changes keep the strongest. */
export function strongerShape(a: FlowShape | undefined, b: FlowShape | undefined): FlowShape {
    return SHAPE_ORDER[Math.max(SHAPE_ORDER.indexOf(a ?? "same"), SHAPE_ORDER.indexOf(b ?? "same"))]!;
}

/** How a read reaches the place it lands. See `flowHere`. */
type Landing = { shape: FlowShape; into?: string; intoPath?: string; underPath?: string; from?: string; fromPath?: string; change?: [number, number]; atItems?: boolean; unwrapped?: FlowShape; unwrappedFrom?: string; unwrappedFromPath?: string; inner?: string; under?: string; wholeResult?: boolean; atDeclarator?: boolean; atReturn?: boolean; guard?: boolean; stopAt?: number;
    /** `.length`, `xs.has(k)`: a fact about the value, so none of it lands. */
    nothing?: boolean };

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
        if (parent.type !== "MemberExpression" || parent.object !== node) break;
        const above = state.ancestors[i - 1];
        // `fns[0](x)` calls what is at `[0]`, so that is read; `x.m()` reads no `.m`.
        const calledHere = above?.type === "CallExpression" && above.callee === parent;
        if (calledHere && !parent.computed) break;
        // `m[0][i].k`: positions and elements are steps of the path too.
        const name = keyRead(parent);
        if (name === undefined) break;
        fields.push(name);
        if (calledHere) break;
        node = parent;
    }
    return fields.length > 1 ? fields.join(".") : undefined;
}

/**
 * The key `o.k` or `o[...]` reads: its name, a string literal's value, or
 * `[]`, any element, for anything else (`xs[i]`, `xs[0]`). A trace lets `[]`
 * stand for any one property, so `obj[k]` on a plain object loses nothing.
 */
export function keyRead(member: TSESTree.MemberExpression): string | undefined {
    if (!member.computed) return fieldNameOf(member.property);
    if (member.property.type !== "Literal") return ELEMENT;
    // `xs[0]`: that position; `o["k"]`: that key.
    const value = member.property.value;
    return typeof value === "string" ? value : typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : ELEMENT;
}

/** Where `element` sits in an array literal: its position, or `[]` past a spread. */
function positionIn(array: TSESTree.ArrayExpression | TSESTree.ArrayPattern, element: TSESTree.Node): string {
    const index = (array.elements as (TSESTree.Node | null)[]).indexOf(element);
    if (index < 0) return ELEMENT;
    for (let i = 0; i < index; i++) {
        const before = array.elements[i];
        if (before?.type === "SpreadElement" || before?.type === "RestElement") return ELEMENT;
    }
    return String(index);
}

/** The property every element of a collection is stored under. */
export const ELEMENT = "[]";

/** Methods that hand back one element of their receiver. */
const ELEMENT_READS = new Set(["at", "pop", "shift", "get", "find", "findLast"]);
/** Methods that hand back the receiver's elements, in a collection again. */
const SAME_ELEMENTS = new Set(["slice", "filter", "concat", "values", "entries", "reverse", "sort", "toSorted", "toReversed", "flat", "splice", "toSpliced"]);
/** Of those, the ones whose elements are the receiver's and nothing else's. */
const ONLY_ITS_ELEMENTS = new Set(["slice", "filter", "values", "reverse", "sort", "toSorted", "toReversed"]);
/** Methods that only check the receiver: none of its elements come out. */
const CHECKS = new Set(["has", "includes", "indexOf", "lastIndexOf"]);

function isInlineFunction(node: TSESTree.Node | undefined): boolean {
    return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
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

/**
 * `top`: walk from that ancestor instead of the node being visited — the
 * expression a value already landed in, to see where that goes in turn.
 */
function flowHere(start: FlowShape = "same", itemsOf?: TSESTree.Node, top = state.ancestors.length - 1, whole = false): Landing {
    const fromLeaf = top === state.ancestors.length - 1;
    let shape = start;
    let candidate: string | undefined;   // key of the property just crossed
    let into: string | undefined;        // key under the outermost object crossed
    // The shape before the one object literal crossed, while only one has
    // been: what taking `into` back out of it gives (`const { k } = { k: x }`).
    let beforeKey: FlowShape | undefined;
    let unwrapped: FlowShape | undefined;
    let wraps = 0;
    let inner: string | undefined;       // key under the object inside the outermost
    // Every object literal's key crossed since the last reset, outermost
    // first; undefined for a computed one.
    let keys: (string | undefined)[] = [];
    // Standing on one call's whole result: its callee crossed, and nothing
    // since but `await`, `!` and casts. `f(x).b` then reads `.b` of it.
    let calls = 0;
    let pure = false;
    let resultFrom: string | undefined;
    // Standing on an object literal: nothing crossed since but what passes a
    // value on unchanged (`x && { k: v }`). Spread into another object
    // literal, its keys are that object's own.
    let onObject = false;
    let merging = false;
    let mergingArray = false;
    const leaf = state.ancestors[top];
    const leafParent = state.ancestors[top - 1];
    const leafGrand = state.ancestors[top - 2];
    let from = fromLeaf && leafParent?.type === "MemberExpression" && leafParent.object === leaf &&
        (leafParent.computed || !(leafGrand?.type === "CallExpression" && leafGrand.callee === leafParent))
        ? keyRead(leafParent)
        : undefined;
    let fromPath = from !== undefined ? fieldPath() : undefined;
    // `.length`, `.size`: a fact about the value, not the value.
    if (fromLeaf && leafParent?.type === "MemberExpression" && leafParent.object === leaf && !leafParent.computed &&
        !(leafGrand?.type === "CallExpression" && leafGrand.callee === leafParent) &&
        (from === "length" || from === "size")) {
        return { shape: "computed", guard: true, nothing: true, stopAt: top - 1 };
    }

    // `xs.get(k)`, `for (… of o.items)`: an element of what was read, when
    // nothing but that read comes between.
    const readAlso = (i: number, key: string) => {
        const read = fromPath !== undefined ? fromPath.split(".").length : from !== undefined ? 1 : 0;
        // Something else came between — unless only steps that keep the
        // elements did: `for (… of [...xs].reverse())` is an element of xs.
        if (i !== top - read && i !== keptAt) return;
        if (from === undefined) from = key;
        else fromPath = `${fromPath ?? from}.${key}`;
    };
    const takeElement = (i: number) => readAlso(i, ELEMENT);
    // The ancestor that still holds the read's elements and nothing else:
    // `[...xs]`, `xs.slice()`, `xs.reverse()`, as far as they go.
    let keptAt: number | undefined;
    const readEnd = () => top - (fromPath !== undefined ? fromPath.split(".").length : from !== undefined ? 1 : 0);
    // The ancestor being crossed; where the value landed is just above it.
    let at = top;
    const landing = (child: TSESTree.Node, final: FlowShape): Landing => {
        const out: Landing = { shape: final, stopAt: at - 1 };
        // The outermost object's property, whatever the shape: `{ a: f(x) }`
        // still holds f's result under `.a`.
        if (into !== undefined) {
            out.under = into;
            const path = pathOfKeys(keys);
            if (path !== undefined) out.underPath = path;
        }
        // Computed too: `n = opts.timeout * 2` depends on `.timeout` alone,
        // so following `.retries` of opts, the trace can pass it by.
        if ((final === "part" || final === "computed") && from !== undefined) {
            out.from = from;
            if (fromPath !== undefined) out.fromPath = fromPath;
        }
        // `{ k: f(x) }`, `{ k: a + b }`: a result or something computed,
        // stored under `.k` all the same.
        if (final !== "contained" && into !== undefined && (final === "result" || final === "computed")) {
            out.into = into;
            const path = pathOfKeys(keys);
            if (path !== undefined) out.intoPath = path;
        }
        if (final === "contained" && into !== undefined) {
            out.into = into;
            const path = pathOfKeys(keys);
            if (path !== undefined) out.intoPath = path;
            if (unwrapped !== undefined) {
                out.unwrapped = unwrapped;
                // `{ k: o.id }`: taken back out, it is still `.id` of o —
                // and only `.id` of o went in, not the rest of it.
                if (unwrapped === "part" && from !== undefined) {
                    out.unwrappedFrom = from;
                    if (fromPath !== undefined) out.unwrappedFromPath = fromPath;
                    out.from = from;
                    if (fromPath !== undefined) out.fromPath = fromPath;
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

    for (let i = top; i > 0; i--) {
        at = i;
        const child = state.ancestors[i]!;
        const parent = state.ancestors[i - 1]!;
        const wasPure: boolean = pure;
        const wasOnObject: boolean = onObject;
        onObject = false;
        // Anything that isn't a landing or one of the cases below ends it.
        if (!(parent.type === "CallExpression" && parent.callee === child)) pure = false;
        switch (parent.type) {
            // Where flow lands: stop.
            case "CallExpression":
            case "NewExpression":
                if (parent.callee === child) {
                    shape = strongerShape(shape, "result");
                    into = undefined;
                    keys = [];
                    unwrapped = undefined;
                    calls++;
                    pure = calls === 1;
                    break;
                }
                // `x.m()`'s receiver, walked straight from the call: the call
                // computes something from it.
                if (parent.callee.type === "MemberExpression" && parent.callee.object === child) {
                    // `xs.map((x) => …)`, asked from `itemFeeds`: an item of xs lands in x.
                    if (parent === itemsOf) {
                        if (!whole) takeElement(i);
                        return { ...landing(child, strongerShape(shape, "part")), atItems: true };
                    }
                    // `fns[0](x)`: what is at `[0]` is called, so that is what was read.
                    if (parent.callee.computed) {
                        readAlso(i, keyRead(parent.callee)!);
                        return landing(parent, strongerShape(shape, "computed"));
                    }
                    const method = fieldNameOf(parent.callee.property);
                    // Only straight from the read: `o.items.get(k)` is still `.items` then an element.
                    if (method !== undefined && CHECKS.has(method)) return { ...landing(parent, strongerShape(shape, "computed")), guard: true, nothing: true };
                    if (method !== undefined && ELEMENT_READS.has(method)) {
                        takeElement(i);
                        return landing(parent, strongerShape(shape, "part"));
                    }
                    if (method !== undefined && SAME_ELEMENTS.has(method)) {
                        // `for (… of xs.slice())`: still one element of xs each.
                        const loop = state.ancestors[i - 2];
                        if (ONLY_ITS_ELEMENTS.has(method) && (keptAt ?? readEnd()) === i &&
                            loop?.type === "ForOfStatement" && loop.right === parent) {
                            keptAt = i - 1;
                            shape = strongerShape(shape, "part");
                            break;
                        }
                        return landing(parent, strongerShape(shape, "part"));
                    }
                    // `p.then((v) => …)`: p goes into v; what comes out is the callback's.
                    if (method === "then" && isInlineFunction(parent.arguments[0])) return { ...landing(parent, "computed"), nothing: true };
                    // `p.catch(…)`, `p.finally(…)`: p's value passes on.
                    if (method === "catch" || method === "finally") return landing(parent, shape);
                    return landing(parent, strongerShape(shape, "computed"));
                }
                // `Promise.resolve(x)`: x, passed along (see visitCall).
                if (parent.type === "CallExpression" && parent.callee.type === "MemberExpression" && !parent.callee.computed &&
                    parent.callee.object.type === "Identifier" && parent.callee.object.name === "Promise" &&
                    parent.callee.property.type === "Identifier" && parent.callee.property.name === "resolve" && parent.arguments.length === 1) {
                    pure = wasPure;
                    onObject = wasOnObject;
                    break;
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
            // `<C a={x} />`: x is the prop, as `{ a: x }` would be (nodes/jsx.ts).
            case "JSXExpressionContainer":
            case "JSXAttribute":
                pure = wasPure;
                onObject = wasOnObject;
                break;
            // `f(x) ?? {}`: still f's result, when there is one.
            case "LogicalExpression":
                // `a && b`: a goes on only when it is falsy, so it is a check
                // on b, as a condition's test is.
                if (parent.operator === "&&" && parent.left === child) {
                    return { ...landing(parent, strongerShape(shape, "computed")), guard: true };
                }
                pure = wasPure;
                onObject = wasOnObject;
                break;
            case "ConditionalExpression":
                // The test decides which value goes on; it isn't one of them.
                if (parent.test === child) return { ...landing(parent, strongerShape(shape, "computed")), guard: true };
                onObject = wasOnObject;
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
                // `f(x).b`, `f(x)[0]`: one property of the result, not all of it.
                if (wasPure && !called) resultFrom = keyRead(parent);
                shape = strongerShape(shape, called ? "computed" : "part");
                into = undefined;
                keys = [];
                unwrapped = undefined;
                break;
            }
            // Inside an object or array. Gap 26 splits an object-literal
            // argument by property, so there the property's value lands itself.
            case "Property": {
                const argAt = !parent.computed && parent.value === child ? argPieceAt(i - 2) : undefined;
                if (argAt !== undefined) {
                    at = argAt;
                    return landing(child, shape);
                }
                candidate = parent.value === child ? keyName(parent) : undefined;
                beforeKey = shape;
                shape = strongerShape(shape, "contained");
                break;
            }
            case "ObjectExpression":
                // `{ ...{ k: v } }`: the same object, as far as keys go.
                if (merging) {
                    merging = false;
                    onObject = true;
                    break;
                }
                onObject = true;
                // The outermost object's property is the one that counts.
                inner = into;
                into = candidate;
                keys.unshift(candidate);
                wraps++;
                unwrapped = wraps === 1 && candidate !== undefined ? beforeKey : undefined;
                candidate = undefined;
                shape = strongerShape(shape, "contained");
                break;
            case "SpreadElement":
                if (wasOnObject && state.ancestors[i - 2]?.type === "ObjectExpression") {
                    merging = true;
                    break;
                }
                // `[...xs]`: xs's elements are the new array's elements.
                if (state.ancestors[i - 2]?.type === "ArrayExpression") {
                    mergingArray = true;
                    break;
                }
                into = undefined;
                keys = [];
                candidate = undefined;
                wraps++;
                unwrapped = undefined;
                inner = undefined;
                shape = strongerShape(shape, "contained");
                break;
            case "ArrayExpression":
                if (mergingArray) {
                    mergingArray = false;
                    // `[...xs]` alone: xs's elements, nothing added.
                    if (parent.elements.length === 1 && (keptAt ?? readEnd()) === i + 1) keptAt = i - 1;
                    break;
                }
                // An element: stored under its position, as an object's value is under its key.
                inner = into;
                into = positionIn(parent, child);
                keys.unshift(into);
                wraps++;
                unwrapped = wraps === 1 ? shape : undefined;
                candidate = undefined;
                shape = strongerShape(shape, "contained");
                break;
            // `for (const x of xs)`: x is one element of xs.
            case "ForOfStatement":
                if (parent.right === child) {
                    takeElement(i);
                    return landing(child, strongerShape(shape, "part"));
                }
                return landing(parent, strongerShape(shape, "computed"));
            default:
                return landing(parent, strongerShape(shape, "computed"));
        }
    }
    return landing(state.ancestors[0]!, shape);
}

/** Casts and `!`: the object literal inside is the one passed. */
export const ARG_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

/**
 * When the object literal at `ancestors[i]` is split into argument pieces
 * (walkArgument in nodes/functions.ts): the index of the argument itself,
 * just below the call. The path is the one walkArgument takes — `&&`, `||`
 * and `??`'s right side, `?:`'s branches, casts, and spreads into another
 * object literal that is split in turn.
 */
function argPieceAt(i: number): number | undefined {
    if (state.ancestors[i]?.type !== "ObjectExpression") return undefined;
    for (let j = i; j > 0; j--) {
        const node = state.ancestors[j]!;
        const up = state.ancestors[j - 1]!;
        if (up.type === "CallExpression" || up.type === "NewExpression") {
            return (up.arguments as TSESTree.Node[]).includes(node) ? j : undefined;
        }
        const passes =
            (up.type === "LogicalExpression" && up.right === node) ||
            (up.type === "ConditionalExpression" && up.test !== node) ||
            (ARG_WRAPPERS.has(up.type) && (up as TSESTree.TSAsExpression).expression === node) ||
            (up.type === "ObjectExpression" && node.type === "SpreadElement") ||
            (up.type === "SpreadElement" && up.argument === node && state.ancestors[j - 2]?.type === "ObjectExpression");
        if (!passes) return undefined;
    }
    return undefined;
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
    for (const { call, targets, whole } of state.itemCalls) {
        const land = flowHere("same", call, undefined, whole);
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
export function carryLanding<T extends { into?: string; intoPath?: string; from?: string; fromPath?: string; change?: [number, number] }>(e: T, fed: T): T {
    const out = { ...e };
    if (out.into === undefined && fed.into !== undefined) {
        out.into = fed.into;
        if (fed.intoPath !== undefined) out.intoPath = fed.intoPath;
    } else if (out.into !== undefined && fed.into !== undefined) {
        // `o.r = { callee: v }`: o holds v at r.callee.
        const outer = out.intoPath ?? out.into;
        if (!outer.endsWith("*")) out.intoPath = `${outer}.${fed.intoPath ?? fed.into}`;
    }
    if (out.from === undefined && fed.from !== undefined) {
        out.from = fed.from;
        if (fed.fromPath !== undefined) out.fromPath = fed.fromPath;
    }
    if (out.change === undefined && fed.change !== undefined) out.change = fed.change;
    return out;
}

/** What comes out of a call Vena can't see is its result, computed from
 *  what went in — never the value itself. `piece`: only part of it is
 *  passed on, so not even a guess at the value itself (`Use.feeds`). */
export function throughUnknownCall(fed: Feed, piece = false): Feed {
    return { ...fed, shape: "computed", ...(piece && { piece: true as const }) };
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

/** `fed`, under what was inside the landing's first property: `{ k: { x: { y: v } } }`
 *  taken at `.k` holds v at `x.y`. */
function withInner(fed: Feed, land: Landing): Feed {
    const rest = land.intoPath !== undefined ? land.intoPath.split(".").slice(1) : land.inner !== undefined ? [land.inner] : [];
    if (rest.length === 0 || rest[0] === "*") return fed;
    fed.into = rest[0]!;
    if (rest.length > 1) fed.intoPath = rest.join(".");
    return fed;
}

/**
 * A feed for `target` from the read being walked, with its shape — or none,
 * when the read never reaches it: `const { j } = { k: x }` takes `.j`, and x
 * sits under `.k`.
 */
export function stampedFeed(target: Binding, start?: FlowShape, top?: number): Feed | undefined {
    const fed = feedOf(target, state.currentFeedsInferred);
    const land = flowHere(start, undefined, top);
    if (land.nothing) return undefined;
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
    // `const { k } = { k: f(x) }`: k is f's result; `const { j } = …`: nothing.
    if (takes !== undefined && land.shape !== "contained" && land.into !== undefined) {
        if (takes !== land.into) return undefined;
        fed.shape = land.shape;
        if (land.change) fed.change = land.change;
        return withInner(fed, land);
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
        return withInner(fed, land);
    }
    // `const [a, b] = xs[i]`, `const { a } = o.b`: the property of what was read.
    if (takes !== undefined && land.atDeclarator && land.shape === "part" && land.from !== undefined) {
        fed.shape = "part";
        fed.from = land.from;
        fed.fromPath = `${land.fromPath ?? land.from}.${takes}`;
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
    if (land.intoPath !== undefined) fed.intoPath = land.intoPath;
    if (land.from !== undefined) fed.from = land.from;
    if (land.fromPath !== undefined) fed.fromPath = land.fromPath;
    if (land.change) fed.change = land.change;
    return fed;
}

/** `stampedFeed` for each target; undefined when none is reached. */
export function stampedFeeds(targets: Binding[], start?: FlowShape, top?: number): Feed[] | undefined {
    const out = targets.flatMap(t => stampedFeed(t, start, top) ?? []);
    return out.length > 0 ? out : undefined;
}

/**
 * Inside a `return`, note on `use` how the result holds the value being read:
 * `returnInto` for `return { a: x }` (the result holds x under `.a`), and
 * `returnFrom` for `return x.a` (the result is `.a` of x, not all of x).
 */
export function markReturn(use: Use, start?: FlowShape, top?: number): void {
    if (!state.inReturnStatement) return;
    let land = flowHere(start, undefined, top);
    const first = land;
    // `return f(x)`, `return { k: x.a + 1 }`: x lands in something new; follow
    // that on to the return, to know which property of the result it is in.
    let computed = false;
    while (!land.atReturn && !land.guard && land.stopAt !== undefined && land.stopAt > 0 && isExpression(state.ancestors[land.stopAt]!)) {
        computed = true;
        land = flowHere("computed", undefined, land.stopAt);
    }
    // `return x && …`, `return x ? a : b`: x only decides what is returned.
    if (land.guard || first.guard) {
        use.returnGuard = true;
        return;
    }
    const way: ReturnWay = {};
    if (land.atReturn && land.under !== undefined) way.into = land.underPath ?? land.under;
    if (computed || !land.atReturn) way.computed = true;
    if ((first.shape === "part" || computed) && first.from !== undefined) way.from = first.fromPath ?? first.from;
    use.returnWay = way;
}

function isExpression(node: TSESTree.Node): boolean {
    return node.type.endsWith("Expression") || node.type === "SpreadElement" || node.type === "Property" ||
        node.type === "TemplateLiteral" || node.type === "TaggedTemplateExpression" || node.type === "JSXElement" ||
        node.type === "JSXExpressionContainer" || node.type === "JSXAttribute" || node.type === "JSXOpeningElement";
}
