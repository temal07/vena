/**
 * The plain layout: one hop per line, every label spelled out. Agents read
 * this one, and the benchmark was tuned against it.
 */
import type { Graph, TraceResult, TraceStep } from "./graph";
import { where } from "./address";
import { hopSites, joinConditions } from "./conditions";
import { usesLine, type UsesOptions } from "./uses";
import { isTestFile } from "./view";
import { relative } from "path";

/**
 * Off by default, because the benchmark was tuned against the trace without them:
 *   uses     each step's `uses:` line (see uses.ts)
 *   concise  for agents: steps in test files are left out (with their branches,
 *            unless `tests`), and a branch that repeats one shown earlier line
 *            for line is collapsed. Checked on two impact questions: half the
 *            text gone, every confirmed impact still shown.
 */
export type PlainOptions = UsesOptions & { uses?: boolean; concise?: boolean };

/** Smallest branch worth collapsing, in lines. */
const MIN_COLLAPSE = 4;

/** Branches that repeat an earlier branch line for line, collapsed to their
 *  first line. Indentation is relative, so the same steps at another depth
 *  still count as a copy. */
function collapseCopies(lines: string[]): string[] {
    const indent = (line: string) => line.length - line.trimStart().length;
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = 0; i < lines.length;) {
        const line = lines[i]!;
        const trimmed = line.trimStart();
        if (trimmed.startsWith("uses:") || trimmed.startsWith("also used") || line.includes("already visited")) {
            out.push(line);
            i++;
            continue;
        }
        const depth = indent(line);
        let end = i + 1;
        while (end < lines.length && indent(lines[end]!) > depth) end++;
        const body = lines.slice(i, end).map((l) => l.slice(depth)).join("\n");
        if (end - i >= MIN_COLLAPSE && seen.has(body)) {
            out.push(`${line} — same steps as shown above`);
            i = end;
            continue;
        }
        seen.add(body);
        out.push(line);
        i++;
    }
    return out;
}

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

export function formatTrace(graph: Graph, result: TraceResult, options: PlainOptions = {}): string[] {
    // Concise: a step in a test file goes, and so does everything below it.
    let hiddenBelow: number | undefined;
    let hiddenTests = 0;
    const steps = result.steps.filter((step) => {
        if (hiddenBelow !== undefined && step.depth > hiddenBelow) return false;
        hiddenBelow = undefined;
        if (options.concise && !options.tests && step.depth > 0 && isTestFile(relative(graph.root, step.node.file))) {
            hiddenBelow = step.depth;
            hiddenTests++;
            return false;
        }
        return true;
    });
    let lines = steps.flatMap((step) => {
        const indent = "  ".repeat(step.depth);
        const at = where(graph, step.node);
        // Marked on the line the hop produced, because "inferred" describes the
        // edge we arrived by, not the node we arrived at — the same node can be
        // reached by a proven edge elsewhere in the same trace.
        const mark = step.inferred ? " ~inferred" : "";
        const cond = plainConditions(graph, step);
        if (step.revisited) return [`${indent}${step.note}${step.node.name} (${at}) — already visited${mark}`];
        const line = `${indent}${step.note}${step.node.name} [${step.node.kind}] (${at})${mark}${cond}`;
        const uses = options.uses ? usesLine(graph, step.node, options) : undefined;
        return uses ? [line, `${indent}    ${uses}${mark}`] : [line];
    });
    if (options.concise) lines = collapseCopies(lines);
    if (hiddenTests > 0) lines.push(`(${hiddenTests} step${hiddenTests === 1 ? "" : "s"} into test files left out — ask with tests: true to see them)`);
    if (result.depthLimited) lines.push(`vena-trace: some branches stopped at the depth limit — raise it with --depth N`);
    if (result.truncated) lines.push(`vena-trace: output truncated at ${result.steps.length} nodes — raise it with --max N`);
    return lines;
}
