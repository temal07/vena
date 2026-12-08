/**
 * The `uses:` line under each step of a trace: every place that reads the
 * value without passing it on, and how — the reads a flow trace can't show,
 * because nothing flows out of them.
 *
 *   res (line 1)
 *     uses: checked (3) · .status read (4) · passed to expect (4) · changed .headers (5)
 *
 * Decided with Temir (2026-12-04): every kind of use; how it was used; for the
 * value and everything it flows into; stop at method calls, pointing to the
 * method when it's the project's own; test uses hidden behind a count.
 */
import { relative } from "path";
import type { Use, UseHow } from "../types";
import type { Graph, GraphNode } from "./graph";
import { isTestFile } from "./view";

export type UsesOptions = {
    /** Show uses in test files too, instead of only counting them. */
    tests?: boolean;
};

/** Most uses listed per step; the rest are counted. High, because for an
 *  impact question a hidden read is a missed answer. */
const MAX_USES = 25;

/** Short source text is cut to this. */
const MAX_DETAIL = 40;

/**
 * The project methods by the place their name is read in a call, so
 * `user.save()` can point to `save`: file:line → the methods called there.
 */
const methodsByLine = new WeakMap<Graph, Map<string, { node: GraphNode; start: number }[]>>();

function methodAt(graph: Graph, use: Use, receiver: string, name: string): GraphNode | undefined {
    let map = methodsByLine.get(graph);
    if (!map) {
        map = new Map();
        for (const node of graph.nodes) {
            if (node.kind !== "function" && node.kind !== "field") continue;
            for (const read of node.uses) {
                const key = `${read.file}:${read.line}`;
                const list = map.get(key) ?? [];
                if (list.length === 0) map.set(key, list);
                list.push({ node, start: read.start });
            }
        }
        methodsByLine.set(graph, map);
    }
    const after = use.start + receiver.length;
    return map.get(`${use.file}:${use.line}`)?.find((m) => m.node.name === name && m.start > after && m.start <= after + 3)?.node;
}

const cut = (text: string) => (text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL - 1)}…`);

/** `.status read`, `checked`, `passed to expect`, `changed .headers`, … */
export function describeUse(graph: Graph, node: GraphNode, use: Use): string | undefined {
    const how: UseHow | undefined = use.how;
    if (!how) return undefined;
    const chain = how.chain ?? [];
    const detail = how.detail ? cut(how.detail) : "";
    // A chain that starts by calling the value reads as code with its name:
    // `parseDomain(env.URL).host`, not `(env.URL).host`.
    // Long arguments are shortened, never the fields: `.host` is the point.
    const shortArgs = (step: string) => step.replace(/\((.{24,})\)$/, (_, args: string) => `(${args.slice(0, 20)}…)`);
    const shown = (steps: string[]) => `${steps[0]?.startsWith("(") ? node.name : ""}${steps.map(shortArgs).join("")}`;

    // A method call ends the description, pointing to the method when it's ours.
    const call = chain.findIndex((step) => /^\.[\w$#]+\(/.test(step));
    if (call !== -1 && how.role === "statement") {
        const fields = call > 0 ? shown(chain.slice(0, call)) : "";
        const name = chain[call]!.match(/^\.([\w$#]+)\(/)![1]!;
        const method = call === 0 ? methodAt(graph, use, node.name, name) : undefined;
        const where = method ? ` → ${relative(graph.root, method.file)}:${method.line}` : "";
        return `calls ${fields}${cut(chain[call]!)}${where}`;
    }

    const on = chain.length > 0 ? `${shown(chain)} ` : "";
    switch (how.role) {
        case "checked": return `${on}checked${detail === "!" ? " (negated)" : detail === "typeof" ? " (typeof)" : ""}`;
        case "compared": return `${on}compared ${detail}`.trim();
        case "computed": return `${on}computed ${detail}`.trim();
        case "defaulted": return `${on}defaulted ${detail}`.trim();
        case "passed": return `${on}passed to ${detail || "a call"}`;
        case "changed": return `changed ${detail}`;
        case "reassigned": return "reassigned";
        case "placed": return `${on}placed in ${detail}`.trim();
        case "spread": return `${on}spread`;
        case "iterated": return `${on}iterated`;
        case "formatted": return `${on}put in a template string`;
        case "rendered": return `${on}rendered${detail ? ` in ${detail}` : ""}`;
        case "key": return `${on}used as a key`;
        case "thrown": return `${on}thrown`;
        case "statement": return chain.length > 0 ? `${shown(chain)} used` : undefined;
        case "stored": case "returned": return chain.length > 0 ? `${shown(chain)} read` : undefined;
        default: return chain.length > 0 ? `${shown(chain)} read` : undefined;
    }
}

/**
 * The `uses:` line for a node, or undefined when it has none. Only reads
 * that pass the value nowhere: a read that flows on is already a step of the
 * trace. Uses in another file say which; same-file uses give the line.
 */
export function usesLine(graph: Graph, node: GraphNode, options: UsesOptions = {}): string | undefined {
    const rel = (file: string) => relative(graph.root, file);
    let testUses = 0;
    const labels = new Map<string, string[]>();
    for (const use of node.uses) {
        if (use.feeds && use.feeds.length > 0) continue;
        if (!options.tests && isTestFile(rel(use.file))) {
            testUses++;
            continue;
        }
        const label = describeUse(graph, node, use);
        if (!label) continue;
        const at = use.file === node.file ? `${use.line}` : `${rel(use.file)}:${use.line}`;
        const list = labels.get(label) ?? [];
        if (list.length === 0) labels.set(label, list);
        if (!list.includes(at)) list.push(at);
    }
    const shown = [...labels].slice(0, MAX_USES).map(([label, at]) => `${label} (${at.join(", ")})`);
    const more = labels.size - shown.length;
    const parts: string[] = [];
    if (shown.length > 0) parts.push(`uses: ${shown.join(" · ")}${more > 0 ? ` · …and ${more} more` : ""}`);
    if (testUses > 0) parts.push(`also used in ${testUses} test line${testUses === 1 ? "" : "s"} (ask with tests: true to see them)`);
    return parts.length > 0 ? parts.join("; ") : undefined;
}
