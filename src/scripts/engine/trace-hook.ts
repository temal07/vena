/**
 * A hook to watch the walk as it happens. See src/scripts/trace.ts.
 */
import { state } from "./state";


/**
 * One thing the walker did, reported to whoever is watching. `kind` groups
 * them (declare / resolve / defer / feed / scope), `detail` is the human
 * sentence, `depth` is how deeply nested it was so a printer can indent.
 */
export type TraceEvent = { kind: string; detail: string; depth: number };

/** Start (or, with null, stop) watching the walk. See trace.ts. */
export function setTraceHook(hook: ((event: TraceEvent) => void) | null): void {
    state.onTrace = hook;
    state.traceDepth = 0;
}

/**
 * Report one event. `depthChange` is +1 for "everything after this is nested
 * inside it" (entering a scope) and -1 for leaving one; the decrement happens
 * before reporting so the closing line sits at the same indent as its opener.
 */
export function trace(kind: string, detail: string, depthChange: 0 | 1 | -1 = 0): void {
    if (!state.onTrace) return;
    if (depthChange === -1) state.traceDepth--;
    state.onTrace({ kind, detail, depth: state.traceDepth });
    if (depthChange === 1) state.traceDepth++;
}
