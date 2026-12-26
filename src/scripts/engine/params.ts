/**
 * Arguments and parameters: which parameter an argument lands in, and how
 * (the whole value, one property of it, or a destructured part).
 */
import type { Binding, FlowShape, ParamSlot } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";


/** A feed entry for `target`, flagged inferred only when it is, and carrying
 *  the call it enters when `target` is a per-call parameter copy. */
/** The leaf names a pattern binds, by the start of each identifier. */
function leafStarts(pattern: TSESTree.Node | null | undefined, into: Set<number>): Set<number> {
    if (!pattern) return into;
    switch (pattern.type) {
        case "Identifier": into.add(pattern.range[0]); break;
        case "AssignmentPattern": leafStarts(pattern.left, into); break;
        case "RestElement": leafStarts(pattern.argument, into); break;
        case "ArrayPattern": for (const element of pattern.elements) leafStarts(element, into); break;
        case "ObjectPattern":
            for (const prop of pattern.properties) leafStarts(prop.type === "Property" ? prop.value : prop, into);
            break;
        case "TSParameterProperty": leafStarts(pattern.parameter, into); break;
    }
    return into;
}

/** Gap 26: the slot one parameter node declares, given the names it bound. */
export function slotOf(param: TSESTree.Parameter, names: Binding[]): ParamSlot {
    const slot: ParamSlot = { names };
    if (param.type === "RestElement") slot.rest = true;
    // `{ a, b } = {}` is still an object pattern, with a default.
    const pattern = param.type === "AssignmentPattern" ? param.left : param;
    if (pattern.type !== "ObjectPattern") return slot;
    slot.keys = {};
    for (const prop of pattern.properties) {
        if (prop.type === "RestElement") {
            const restStart = leafStarts(prop.argument, new Set());
            slot.restKey = names.find((n) => restStart.has(n.start));
            continue;
        }
        if (prop.computed) continue;
        const key = prop.key.type === "Identifier" ? prop.key.name
            : prop.key.type === "Literal" ? String(prop.key.value) : undefined;
        if (key === undefined) continue;
        const starts = leafStarts(prop.value, new Set());
        slot.keys[key] = names.filter((n) => starts.has(n.start));
    }
    return slot;
}

/**
 * Gap 26: the parameters an argument lands in. `index` is the argument's
 * position; `key` is set when it is one property of an object-literal argument.
 *
 *   - a plain or array parameter: its names, whatever the key;
 *   - an object pattern: with a key, the names that property binds, or the
 *     pattern's `...rest`, or none — the callee doesn't read it; without one,
 *     every name, as `const { a, b } = o` gives each a part of `o`;
 *   - past the last parameter: a trailing `...args`, which takes them all.
 *
 * Undefined when there is no parameter at that position (or no slots at all):
 * the caller's fallback applies, as for an unknown call. An empty list is an
 * answer — the value reaches no parameter.
 */
/**
 * What arrives at those parameters: one property of an object-literal argument
 * landing in a parameter that doesn't destructure it arrives inside the object.
 */
/**
 * How an argument arrives at one parameter: a property of an object-literal
 * argument in a plain parameter is `contained` under that property; a whole
 * object in a destructured parameter gives each name a `part` — its property.
 */
export function argLanding(fn: Binding | undefined, index: number, key: string | undefined, param: Binding): { shape?: FlowShape; into?: string; from?: string } {
    const slots = fn?.slots;
    const slot = slots?.[index] ?? (slots?.[slots.length - 1]?.rest ? slots[slots.length - 1] : undefined);
    if (!slot) return {};
    // `f(...xs)` with `function f(...items)`: each argument is one element of items.
    if (slot.rest && key === undefined) return { shape: "contained", into: "[]" };
    if (key !== undefined) return slot.keys ? {} : { shape: "contained", into: key };
    if (!slot.keys) return {};
    const taken = Object.entries(slot.keys).find(([, names]) => names.includes(param))?.[0];
    return taken !== undefined ? { shape: "part", from: taken } : {};
}

export function argShape(fn: Binding | undefined, index: number, key?: string): FlowShape | undefined {
    if (key === undefined) return undefined;
    const slots = fn?.slots;
    const slot = slots?.[index] ?? (slots?.[slots.length - 1]?.rest ? slots[slots.length - 1] : undefined);
    return slot && !slot.keys ? "contained" : undefined;
}

export function argTargets(fn: Binding | undefined, index: number, key?: string): Binding[] | undefined {
    const slots = fn?.slots;
    if (!slots) {
        // A binding with parameters but no slots predates them; read it flat.
        const flat = fn?.params?.[index];
        return flat ? [flat] : undefined;
    }
    let slot = slots[index];
    if (!slot) {
        const last = slots[slots.length - 1];
        if (last?.rest && index >= slots.length - 1) slot = last;
    }
    if (!slot) return undefined;
    if (key === undefined || !slot.keys) return slot.names;
    return slot.keys[key] ?? (slot.restKey ? [slot.restKey] : []);
}
