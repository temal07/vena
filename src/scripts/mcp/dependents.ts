/**
 * Tool 1: "If I change this, what still depends on this data?"
 *
 * The forward trace vena-trace prints, returned as text instead. Follows the
 * CLI's address handling (query/cli.ts): the address must name a file, and one
 * that matches several declarations traces none of them and lists them instead
 * (capped), so the agent picks one rather than getting a trace of the wrong thing.
 */
import { addressProblem, matchList, nearestNamed, resolveImported, resolveLine, resolveTarget, where } from "../query/address";
import type { Graph, GraphIndex, GraphNode } from "../query/graph";
import { formatTrace } from "../query/plain";
import { traverse, type TraverseOptions } from "../query/traverse";

export type DependentsOptions = Pick<TraverseOptions, "strict" | "maxDepth" | "maxNodes"> & {
    /** List uses in test files instead of only counting them. */
    tests?: boolean;
    /** Each step's `uses:` line. Default true. */
    uses?: boolean;
};

export type DependentsAnswer = { text: string; isError?: boolean };

export function dependents(graph: Graph, index: GraphIndex, target: string, options: DependentsOptions = {}): DependentsAnswer {
    const traceOptions: TraverseOptions = { strict: options.strict, maxDepth: options.maxDepth, maxNodes: options.maxNodes, direction: "forward" };
    const trace = (start: GraphNode) =>
        formatTrace(graph, traverse(graph, index, start, traceOptions), { uses: options.uses ?? true, concise: options.uses ?? true, tests: options.tests }).join("\n");
    const address = (node: GraphNode) => `${where(graph, node)}:${node.name}`;

    const problem = addressProblem(target);
    if (problem) return { text: problem, isError: true };

    const starts = resolveTarget(graph, target);

    if (starts.length > 1) {
        return {
            text: `${starts.length} declarations match ${target}. Call again with one of these addresses:\n` +
                matchList(graph, starts).join("\n"),
        };
    }

    if (starts.length === 1) return { text: trace(starts[0]!) };

    // A name the file imports: trace the declaration it comes from.
    const imported = resolveImported(graph, target);
    if (imported.length === 1) {
        const node = imported[0]!.node;
        return { text: `${target} is imported; traced its declaration, ${address(node)}.\n\n${trace(node)}` };
    }

    // `file:line:name` with the line a little off: the name decides.
    const nearest = nearestNamed(graph, target);
    if (nearest) {
        return { text: `No ${target}; traced ${address(nearest)}, the nearest \`${nearest.name}\` in that file.\n\n${trace(nearest)}` };
    }

    // A line that declares nothing: trace where the line sends its values.
    const line = resolveLine(graph, target);
    if (!line) {
        return {
            text: `Nothing matches ${target}. Use file:line:name (e.g. src/user.ts:42:email), file:name or file:line.`,
            isError: true,
        };
    }

    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const through = options.strict ? line.through.filter((edge) => !edge.inferred) : line.through;
    const from = through.length > 0
        ? [...new Map(through.map((edge) => [edge.target, byId.get(edge.target)!])).values()]
        : line.used;
    const intro = through.length > 0
        ? `Nothing is declared on ${target}; it sends values to ${from.length} place(s):`
        : `Nothing is declared on ${target} and nothing flows through it; tracing the values it reads:`;
    return { text: [intro, ...from.map(trace)].join("\n\n") };
}
