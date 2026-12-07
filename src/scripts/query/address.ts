/**
 * Addresses: `file:line`, `file:name`, `file:line:name` or a bare name, turned
 * into the nodes (or the flow through a line) they mean.
 */
import { relative } from "path";
import type { Graph, GraphEdge, GraphNode } from "./graph";

/* --------------------------------------------------------------- addressing */

/** `file:line` relative to the analyzed project root. Also the address format
 *  `resolveTarget` accepts, so anything printed can be pasted straight back. */
export function where(graph: Graph, node: GraphNode): string {
    // `process`, `window`: one node for the whole project, with no place.
    if (node.kind === "global") return "global";
    return `${relative(graph.root, node.file)}:${node.line}`;
}

/**
 * True when `spec` names this node's file. Matches the whole relative path or
 * any trailing run of *complete* segments, so `compose.ts` finds `compose.ts`
 * but not `foo-compose.ts` — a bare `endsWith` would silently match the wrong
 * file and there is no way to notice from the output.
 */
function fileMatches(graph: Graph, node: GraphNode, spec: string): boolean {
    if (node.file === spec) return true;
    const rel = relative(graph.root, node.file);
    return rel === spec || rel.endsWith(`/${spec}`);
}

/**
 * Find the nodes an address refers to. Three forms:
 *
 *   res              — any node named `res` (convenient, often ambiguous)
 *   compose.ts:38    — the node at that file and line
 *   compose.ts:res   — the node named `res` in that file
 *   compose.ts:38:res — the node named `res` on that line, the form agents
 *                      tend to write, and the one ambiguity hints print
 *   global:process   — a data global (`process`, `window`, …), which has no
 *                      file or line of its own
 *
 * Split on the *last* colon so paths keep working, then let the right-hand side
 * decide: all digits means a line number, anything else means a name.
 *
 * Note the address uses `line`, while `node.id` uses `start` (a byte offset).
 * They are different numbers for the same node, so an address can't be turned
 * into an id arithmetically — resolution is a scan.
 */
export function resolveTarget(graph: Graph, address: string): GraphNode[] {
    // `global:process`: a data global has no file or line, so it has its own form.
    const global = address.match(/^global:([\w$]+)$/);
    if (global) return graph.nodes.filter((node) => node.kind === "global" && node.name === global[1]);
    const withName = lineAndName(address);
    if (withName) {
        return graph.nodes.filter((node) =>
            node.line === withName.line && node.name === withName.name && fileMatches(graph, node, withName.file));
    }
    const colon = address.lastIndexOf(":");
    if (colon === -1) return graph.nodes.filter((node) => node.name === address);

    const filePart = address.slice(0, colon);
    const rest = address.slice(colon + 1);

    if (/^\d+$/.test(rest)) {
        const line = Number(rest);
        return graph.nodes.filter((node) => node.line === line && fileMatches(graph, node, filePart));
    }
    return graph.nodes.filter((node) => node.name === rest && fileMatches(graph, node, filePart));
}

/**
 * Why an address can't be traced as given, or undefined when it can. Every
 * address must name a file: a bare name is a word, not a piece of data
 * (`user` is 2,557 declarations on Outline). `resolveTarget` itself still
 * accepts bare names, for code and tests that look nodes up by name.
 */
export function addressProblem(address: string): string | undefined {
    if (address.includes(":")) return undefined;
    return `\`${address}\` names no file. Say which data you mean: file:line:name ` +
        `(e.g. src/user.ts:42:email), file:name (src/user.ts:email), file:line (src/user.ts:42), ` +
        `or global:process for a global such as process.env.`;
}

/**
 * For a `file:name` or `file:line:name` that matched no declaration: the
 * declarations that name is *imported* from in that file, with the local
 * name — the name code in that file reads it by, which may differ
 * (`import env from "./env"` means a declaration called `default`).
 */
export function resolveImported(graph: Graph, address: string): { node: GraphNode; local: string }[] {
    const colon = address.lastIndexOf(":");
    if (colon === -1 || /^\d+$/.test(address.slice(colon + 1))) return [];
    const name = address.slice(colon + 1);
    const withName = lineAndName(address);
    const filePart = withName ? withName.file : address.slice(0, colon);
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const found = new Map<string, { node: GraphNode; local: string }>();
    for (const imported of graph.imports ?? []) {
        if (imported.name !== name || !pathMatches(graph, imported.file, filePart)) continue;
        const node = byId.get(imported.target);
        if (node) found.set(node.id, { node, local: name });
    }
    return [...found.values()];
}

/** How many matches an ambiguous address lists before it stops. */
export const MATCH_LIST_LIMIT = 20;

/**
 * The declarations an ambiguous address matched, one pasteable address per
 * line. Capped: a test file can declare the same `res` hundreds of times
 * (395 in one Outline file), and the full list helps nobody.
 */
export function matchList(graph: Graph, matches: GraphNode[], limit = MATCH_LIST_LIMIT): string[] {
    const lines = matches.slice(0, limit).map((node) => `  ${where(graph, node)}:${node.name} [${node.kind}]`);
    if (matches.length > limit) {
        lines.push(`  …and ${matches.length - limit} more. Add the line number (file:line:name) to pick one.`);
    }
    return lines;
}

/** `file:line:name`, split — or undefined for any other form. */
function lineAndName(address: string): { file: string; line: number; name: string } | undefined {
    const match = address.match(/^(.+):(\d+):([^:/]+)$/);
    return match ? { file: match[1]!, line: Number(match[2]), name: match[3]! } : undefined;
}

/**
 * For a `file:line:name` that matched nothing: the declaration of that name in
 * that file closest to the line. An off-by-a-few line number is the usual
 * mistake, and the name says what was meant.
 */
export function nearestNamed(graph: Graph, address: string): GraphNode | undefined {
    const wanted = lineAndName(address);
    if (!wanted) return undefined;
    let best: GraphNode | undefined;
    for (const node of graph.nodes) {
        if (node.name !== wanted.name || !fileMatches(graph, node, wanted.file)) continue;
        if (!best || Math.abs(node.line - wanted.line) < Math.abs(best.line - wanted.line)) best = node;
    }
    return best;
}

/** `fileMatches` for a path rather than a node. */
function pathMatches(graph: Graph, file: string, spec: string): boolean {
    if (file === spec) return true;
    const rel = relative(graph.root, file);
    return rel === spec || rel.endsWith(`/${spec}`);
}

/**
 * For a `file:line` that declares nothing — `id: share.id,` inside a call,
 * `user,` inside an object — what the line does instead. Agents point at the
 * line where something happens, so this is what they ask about most.
 *
 *   through — every edge with an occurrence on that line: the flow that
 *             passes through it. Forward starts from their targets, backward
 *             from their sources.
 *   used    — when nothing flows through: the declarations the line reads,
 *             each traceable from where it was declared.
 *
 * Undefined when the address isn't `file:line`, or the line reads nothing.
 */
export function resolveLine(graph: Graph, address: string): { through: GraphEdge[]; used: GraphNode[] } | undefined {
    const colon = address.lastIndexOf(":");
    if (colon === -1 || !/^\d+$/.test(address.slice(colon + 1))) return undefined;
    const filePart = address.slice(0, colon);
    const line = Number(address.slice(colon + 1));
    const onLine = (o: { file: string; line: number }) => o.line === line && pathMatches(graph, o.file, filePart);

    const through = graph.edges.filter((edge) => edge.occurrences.some(onLine));
    const used = through.length > 0 ? [] : graph.nodes.filter((node) => node.uses.some(onLine));
    return through.length > 0 || used.length > 0 ? { through, used } : undefined;
}
