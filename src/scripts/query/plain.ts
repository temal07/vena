/**
 * The plain layout: one hop per line, every label spelled out. Agents read
 * this one, and the benchmark was tuned against it.
 */
import type { Graph, TraceResult, TraceStep } from "./graph";
import { where } from "./address";
import { hopSites, joinConditions } from "./conditions";

/** The plain trace's tail for a hop: which return, and under what conditions. */
function plainConditions(graph: Graph, step: TraceStep): string {
    const sites = hopSites(step);
    const only = (when: string[]) => (when.length > 0 ? ` only if ${joinConditions(when)}` : "");
    if (step.via?.returned) {
        if (sites.length === 0) return "";
        return ` — returned at line ${sites.map((s) => `${s.line}${only(s.when)}`).join(", ")}`;
    }
    return sites.length > 0 ? ` —${only(sites[0]!.when)}` : "";
}

export function formatTrace(graph: Graph, result: TraceResult): string[] {
    const lines = result.steps.map((step) => {
        const indent = "  ".repeat(step.depth);
        const at = where(graph, step.node);
        // Marked on the line the hop produced, because "inferred" describes the
        // edge we arrived by, not the node we arrived at — the same node can be
        // reached by a proven edge elsewhere in the same trace.
        const mark = step.inferred ? " ~inferred" : "";
        const cond = plainConditions(graph, step);
        return step.revisited
            ? `${indent}${step.note}${step.node.name} (${at}) — already visited${mark}`
            : `${indent}${step.note}${step.node.name} [${step.node.kind}] (${at})${mark}${cond}`;
    });
    if (result.depthLimited) lines.push(`vena-trace: some branches stopped at the depth limit — raise it with --depth N`);
    if (result.truncated) lines.push(`vena-trace: output truncated at ${result.steps.length} nodes — raise it with --max N`);
    return lines;
}
