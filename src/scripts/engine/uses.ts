/**
 * Recording a use of a declaration, and which declarations it feeds.
 */
import type { Binding, Use } from "../types";
import { conditionsHere } from "./conditions";
import { howUsed } from "./how";
import { type Feed, state } from "./state";



export function feedOf(target: { name: string; file: string; line: number; start: number; call?: number }, inferred: boolean): Feed {
    const fed: Feed = { name: target.name, file: target.file, line: target.line, start: target.start };
    if (inferred) fed.inferred = true;
    if (target.call !== undefined) fed.call = target.call;
    return fed;
}

/**
 * Record `use` against the declaration it resolved to, and - if it happend 
 * inside a return - note on the enclosing function that this declaration
 * escapes through it. Shared by the immediate path and the deferred retry 
 * so a forward reference inside a `return` still stamps `returns`.
 */
export function attachUse(found: Binding, use: Use, wasInReturnStatement: boolean, fn: Binding | null): void {
    const returnInto = use.returnInto;
    const returnFrom = use.returnFrom;
    delete use.returnInto;
    delete use.returnFrom;
    if (wasInReturnStatement && fn) {
        if (!Array.isArray(fn.returns)) {
            fn.returns = [];
        }
        let entry = fn.returns.find(
            r => r.start === found.start && r.file === found.file
        );
        if (!entry) {
            // push the IDENTITY of the thing being returned:
            entry = { name: found.name, file: found.file, start: found.start };
            if (returnInto !== undefined) entry.into = returnInto;
            if (returnFrom !== undefined) entry.from = returnFrom;
            fn.returns.push(entry);
        } else {
            // Handed back under another property, or whole: no one property.
            if (entry.into !== returnInto) delete entry.into;
            if (entry.from !== returnFrom) delete entry.from;
        }
        // Which `return` it was, and when that return runs.
        entry.at ??= [];
        if (!entry.at.some((a) => a.line === use.line)) {
            entry.at.push(use.when ? { line: use.line, when: use.when } : { line: use.line });
        }
        // `return f(x)` hands back the result of that call, not `f` itself.
        if (use.call !== undefined) {
            entry.calls ??= [];
            if (!entry.calls.includes(use.call)) entry.calls.push(use.call);
        } else {
            entry.direct = true;
        }
    }

    found.uses.push(use);
}

// Build a Use from an Identifier-like node.
export function makeUse(idNode: any): Use {
    const use: Use = {
        name: idNode.name || String(idNode.value),
        line: idNode.loc?.start.line ?? -1,
        start: idNode.range?.[0] ?? -1,
        file: state.currentFile,
    };
    const how = howUsed(idNode);
    if (how) use.how = how;
    // Only a use that carries a value somewhere can be asked "when?".
    if (state.currentFeedTargets.length > 0 || state.inReturnStatement) {
        const when = conditionsHere();
        if (when.length > 0) use.when = when;
    }
    return use;
}
