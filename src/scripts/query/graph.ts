/**
 * The graph's on-disk shapes, and the index a trace walks.
 */
import type { Binding, FlowShape } from "../types";

// Mirrors the shapes flow.ts serializes — kept local because they describe
// the on-disk artifact, not the in-memory analysis model in types.ts.
export type GraphNode = Binding & { id: string };
export type Occurrence = {
    file: string; line: number; code: string; argOf?: number; resultOf?: number;
    shape?: FlowShape; into?: string; intoPath?: string; from?: string; fromPath?: string; change?: string;
    /** Conditions the flow happens under, innermost first; see types.ts. */
    when?: string[];
    /** Only while the graph is built, never on disk: see types.ts. */
    piece?: true;
};
export type GraphEdge = { source: string; target: string; occurrences: Occurrence[]; inferred?: boolean; shape?: FlowShape };
/** An import that reached a project declaration; see types.ts. */
export type GraphImport = { file: string; line: number; name: string; target: string };
export type Graph = { root: string; nodes: GraphNode[]; edges: GraphEdge[]; imports?: GraphImport[] };

export type Direction = "forward" | "backward";

/** Defaults chosen for an agent-sized answer, not an exhaustive one. */
export const DEFAULT_DEPTH = 8;
export const DEFAULT_MAX = 200;
/** Calls a trace remembers being inside before it forgets the outermost. */
export const MAX_CALL_DEPTH = 8;

/**
 * One line of a trace. Flat rather than a tree: `depth` carries the shape, and a
 * flat list is what both the printer and a future MCP wrapper want to hand back.
 */
export type TraceStep = {
    node: GraphNode;
    depth: number;
    /** How we arrived — the source line for a direct edge, or the return hop. */
    note: string;
    /** Seen earlier in this traversal; not expanded again. */
    revisited: boolean;
    /** The edge we arrived by was inferred — the value passed through a call
     *  whose callee never resolved, so this hop is assumed, not proven. Gap 18. */
    inferred?: boolean;
    /** What the hop went through: the edge (its occurrences), or a function's
     *  `return` — which lines, under which conditions. Absent on the start. */
    via?: Via;
    /** With `functionValues`: this function is the value traced, not its result. */
    asValue?: true;
};

/** How a step was reached: an edge, or a `return`. */
export type Via = { edge?: GraphEdge; returned?: Returned };

export type TraceResult = {
    steps: TraceStep[];
    /** Hit `maxNodes` and stopped early. */
    truncated: boolean;
    /** Some branch stopped at `maxDepth` rather than running out of edges. */
    depthLimited: boolean;
};

/* ---------------------------------------------------------------- indexing */

export type GraphIndex = {
    byId: Map<string, GraphNode>;
    /** id -> edges leaving it. */
    outgoing: Map<string, GraphEdge[]>;
    /** id -> edges arriving at it. The mirror that makes `--back` possible. */
    incoming: Map<string, GraphEdge[]>;
    /**
     * Inverse of `returns`: declaration id -> functions that hand it back.
     * Precomputed so a forward visit is a lookup instead of a scan over every
     * function node in the graph.
     */
    returnedBy: Map<string, { fn: GraphNode; returned: Returned }[]>;
    /** Parameter id -> the function that declares it. */
    ownerOf: Map<string, GraphNode>;
};

export type Returned = NonNullable<GraphNode["returns"]>[number];

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const existing = map.get(key);
    if (existing) existing.push(value);
    else map.set(key, [value]);
}

export function indexGraph(graph: Graph): GraphIndex {
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const outgoing = new Map<string, GraphEdge[]>();
    const incoming = new Map<string, GraphEdge[]>();

    for (const edge of graph.edges) {
        push(outgoing, edge.source, edge);
        push(incoming, edge.target, edge);
    }

    const returnedBy = new Map<string, { fn: GraphNode; returned: Returned }[]>();
    const ownerOf = new Map<string, GraphNode>();
    for (const node of graph.nodes) {
        if (node.kind !== "function") continue;
        for (const returned of node.returns ?? []) {
            push(returnedBy, `${returned.file}:${returned.start}`, { fn: node, returned });
        }
        for (const param of node.params ?? []) {
            ownerOf.set(`${param.file}:${param.start}`, node);
        }
    }

    return { byId, outgoing, incoming, returnedBy, ownerOf };
}
