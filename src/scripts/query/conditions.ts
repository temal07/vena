/**
 * Conditions a hop happens under, written the way a reader says them.
 */
import type { TraceStep } from "./graph";

/** `(x)` → `x`, when the outer parentheses wrap the whole thing. */
function unwrap(text: string): string {
    if (!text.startsWith("(") || !text.endsWith(")")) return text;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")") depth--;
        if (depth === 0 && i < text.length - 1) return text;
    }
    return text.slice(1, -1);
}

/** A condition the way a reader says it: `not !x` is `x`, and `not a === b`
 *  needs brackets to mean what it says. */
export function readableCondition(cond: string): string {
    if (!cond.startsWith("not ")) return cond;
    const test = unwrap(cond.slice(4));
    if (/^!(?!=)/.test(test)) return unwrap(test.slice(1));
    // `not a !== b` is `a === b`, when the comparison is the whole test.
    const flip: Record<string, string> = { "===": "!==", "!==": "===", "==": "!=", "!=": "==" };
    const compare = test.match(/^([^&|?=!<>]+?)\s*(===|!==|==|!=)\s*([^&|?=!<>]+)$/);
    if (compare) return `${compare[1]} ${flip[compare[2]!]} ${compare[3]}`;
    return /\s/.test(test) ? `not (${test})` : `not ${test}`;
}

/** Conditions read as one: `a and (b || c)`. */
export function joinConditions(when: string[]): string {
    if (when.length < 2) return when.join("");
    return when.map((c) => (/\|\||\?\?|\s\?\s/.test(c) && !c.startsWith("not (") ? `(${c})` : c)).join(" and ");
}

/** Where a hop happened and what it needed, outermost condition first:
 *  each `return` it left by, or the line of the edge it took. An edge's
 *  conditions count only when every occurrence has some — one unconditional
 *  occurrence means the flow can always happen. */
export function hopSites(step: TraceStep): { line: number; when: string[] }[] {
    const order = (when?: string[]) => (when ?? []).map(readableCondition).reverse();
    if (step.via?.returned) {
        return (step.via.returned.at ?? []).map((at) => ({ line: at.line, when: order(at.when as string[] | undefined) }));
    }
    const occurrences = step.via?.edge?.occurrences ?? [];
    const first = occurrences[0];
    if (!first || !occurrences.every((o) => o.when && o.when.length > 0)) return [];
    return [{ line: first.line, when: order(first.when) }];
}
