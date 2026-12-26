/**
 * view.ts — what a trace shows a person, worked out once and drawn twice:
 * as terminal text (pretty.ts) and as a web page (html.ts).
 *
 *   - the value first: what it is, what it's made of, and where those parts
 *     come from — one hop back, so `candidate = base + extension` says what
 *     `base` and `extension` are;
 *   - how far it reaches;
 *   - the trace as a tree, engine labels turned into plain words;
 *   - every hop's conditions (`only if files.has(candidate)`) that weren't
 *     already said further up the path, and the line of the `return` a value
 *     leaves by rather than the line its function starts;
 *   - a branch reached twice in full is labelled, and kept only the first time;
 *   - test files folded into a count unless asked for.
 *
 * Nothing here formats: no colours, padding or tree characters. Those belong
 * to whoever draws it.
 */
import { relative } from "path";
import { readFileSync } from "fs";
import type { Graph, GraphEdge, GraphIndex, GraphNode, Occurrence, TraceResult, TraceStep } from "./graph";
import { hopSites } from "./conditions";

export type ViewOptions = {
    direction: "forward" | "backward";
    /** Show hops into test files instead of counting them. */
    tests?: boolean;
};

/** One thing the start value is made from (or, for a parameter, passed in as). */
export type Part = {
    node: GraphNode;
    /** As read in the source: `binding.source`, not `binding`. */
    name: string;
    /** `variable`, `param of f()`, … */
    describe: string;
    /** `:12`, or `other/file.ts:12` when it's in another file. */
    place: string;
    /** For a parameter: the call site it's passed in at. */
    at?: string;
    /** What it is defined as, unclipped. */
    own?: string;
    /** "from" or "passed in as": how the feeders below relate to it. */
    feedersLabel: "from" | "passed in as";
    /** One hop further back, at most four. */
    feeders: { name: string; line: string; holds?: string }[];
    moreFeeders: number;
    feedersInTests: number;
};

/** One hop of the trace. */
export type Hop = {
    /** Unique within the view. */
    key: string;
    node: GraphNode;
    /** Words before the name: "returned by", "into". */
    lead?: string;
    /** `resolveImport()`, `next`, `f(param)`. */
    name: string;
    /** `:201`, `file.ts:12`, `:195 :201` for several returns. */
    where: string;
    /** The line it happens on: the first `return` for a value leaving a
     *  function, else the declaration's line. */
    line: number;
    /** Every `return` line it leaves by, for a value leaving a function. */
    returnLines?: number[];
    /** `= base + extension`, `stored in .p`, `one of xs`, unclipped. */
    detail?: string;
    /** Left a function through `return` (its detail is never shortened). */
    returned: boolean;
    /** Passed through a call vena couldn't resolve. */
    inferred: boolean;
    /** Conditions not already said further up this path. `which` names the
     *  return line when the function has several. */
    conditions: { which: string; when: string[] }[];
    /** Labelled because the same branch is reached twice; `again` on the
     *  second time, whose children are not repeated. */
    repeat?: { label: string; again: boolean };
    /** The hop has children in the trace, even when they're not repeated here. */
    hasChildren: boolean;
    children: Hop[];
};

export type TraceView = {
    direction: "forward" | "backward";
    root: string;
    start: GraphNode;
    startDescribe: string;
    startPlace: string;
    definition?: string;
    /** Forward only. */
    madeFrom?: {
        heading: "made from" | "passed in as";
        parts: Part[];
        /** Parts beyond the eight shown. */
        more: number;
        /** Parts in test files, not shown. */
        inTests: number;
    };
    heading: "Where it goes" | "Where it comes from";
    reach: string;
    testHops: number;
    hops: Hop[];
    depthLimited: boolean;
    truncated: boolean;
    stepCount: number;
};

/** A test file: `*.test.ts`, `*.spec.ts`, or anything under a tests folder. */
export function isTestFile(file: string): boolean {
    return /(^|\/)(tests?|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

type Tree = { step: TraceStep; children: Tree[] };

/** The flat, depth-tagged steps back into a tree. */
function toTree(steps: TraceStep[]): Tree | undefined {
    const stack: Tree[] = [];
    let root: Tree | undefined;
    for (const step of steps) {
        const tree: Tree = { step, children: [] };
        stack.length = step.depth;
        if (step.depth === 0) root = tree;
        else stack[step.depth - 1]?.children.push(tree);
        stack[step.depth] = tree;
    }
    return root;
}

/** Keeps the right-hand side of `const x = …` / `x = …`, the part that says what x is. */
export function rightSide(code: string, name: string): string | undefined {
    const escaped = name.replace(/[$]/g, "\\$&");
    const match = code.match(new RegExp(`^(?:export\\s+)?(?:(?:const|let|var)\\s+)?(?:this\\.)?${escaped}\\b[^=]*?=(?!=)\\s*(.+?);?$`));
    return match?.[1];
}

/** `for (const x of xs) {` → `xs`: what a loop variable is one element of. */
export function loopSource(code: string): string | undefined {
    return code.match(/^for\s*(?:await\s*)?\(\s*(?:const|let|var)\s+.+?\s+of\s+(.+?)\)\s*\{?\s*$/)?.[1];
}

/** Source files read once each — the graph carries one line per occurrence,
 *  not per declaration. */
const sources = new Map<string, string[] | undefined>();
export function sourceLines(file: string): string[] | undefined {
    if (!sources.has(file)) {
        try { sources.set(file, readFileSync(file, "utf8").split("\n")); } catch { sources.set(file, undefined); }
    }
    return sources.get(file);
}
function sourceLine(file: string, line: number): string | undefined {
    return sourceLines(file)?.[line - 1]?.trim();
}

export function buildView(graph: Graph, index: GraphIndex, result: TraceResult, options: ViewOptions): TraceView | undefined {
    const rel = (file: string) => relative(graph.root, file);
    const backward = options.direction === "backward";
    const tree = toTree(result.steps);
    if (!tree) return undefined;
    const start = tree.step.node;

    /* ---------------------------------------------------------- the value */

    const describe = (node: GraphNode): string => {
        if (node.kind === "param") {
            const owner = index.ownerOf.get(node.id);
            return owner ? `param of ${owner.name}()` : "param";
        }
        return node.kind === "function" ? "function" : node.kind;
    };

    /** What a node is defined as: the right side of its declaration line, or
     *  what a loop variable is one element of. Read from the source, so a
     *  literal (`[".ts", ".tsx"]`), which feeds nothing, still shows. */
    const definition = (node: GraphNode): string | undefined => {
        if (node.kind === "function" || node.kind === "param" || node.kind === "class") return undefined;
        const code = sourceLine(node.file, node.line);
        if (code === undefined) return undefined;
        const rhs = rightSide(code, node.name);
        if (rhs && rhs !== "{" && rhs !== "[") return rhs;
        const loop = loopSource(code);
        return loop ? `one of ${loop}` : undefined;
    };

    /** The source of an edge, as read: `binding.source`, not `binding`. */
    const sourceName = (edge: GraphEdge, node: GraphNode) => {
        const from = edge.occurrences.find((o) => o.from !== undefined)?.from;
        // `[]`: an element, written the way indexing is.
        return from === "[]" ? `${node.name}[…]` : from !== undefined ? `${node.name}.${from}` : node.name;
    };

    const view: TraceView = {
        direction: options.direction,
        root: graph.root,
        start,
        startDescribe: describe(start),
        startPlace: `${rel(start.file)}:${start.line}`,
        definition: definition(start),
        heading: backward ? "Where it comes from" : "Where it goes",
        reach: "",
        testHops: 0,
        hops: [],
        depthLimited: result.depthLimited,
        truncated: result.truncated,
        stepCount: result.steps.length,
    };

    // Made from: what feeds the value, and one hop further, what feeds those.
    if (!backward) {
        const parts = (index.incoming.get(start.id) ?? [])
            .map((edge) => ({ edge, node: index.byId.get(edge.source) }))
            .filter((p): p is { edge: GraphEdge; node: GraphNode } => !!p.node && p.node.id !== start.id);
        const shown = parts.filter((p) => options.tests || !isTestFile(p.node.file));
        if (shown.length > 0) {
            view.madeFrom = {
                heading: start.kind === "param" ? "passed in as" : "made from",
                parts: [],
                more: Math.max(0, shown.length - 8),
                inTests: parts.length - shown.length,
            };
            for (const { edge, node } of shown.slice(0, 8)) {
                const at = edge.occurrences[0];
                const part: Part = {
                    node,
                    name: sourceName(edge, node),
                    describe: describe(node),
                    place: node.kind === "global" ? "global"
                        : node.file === start.file ? `:${node.line}` : `${rel(node.file)}:${node.line}`,
                    at: start.kind === "param" && at ? `${at.file === start.file ? "" : rel(at.file)}:${at.line}` : undefined,
                    feedersLabel: node.kind === "param" ? "passed in as" : "from",
                    feeders: [],
                    moreFeeders: 0,
                    feedersInTests: 0,
                };
                view.madeFrom.parts.push(part);
                if (start.kind === "param") continue;
                // One hop further back.
                const feeders = (index.incoming.get(node.id) ?? [])
                    .map((e) => ({ e, n: index.byId.get(e.source) }))
                    .filter((f): f is { e: GraphEdge; n: GraphNode } => !!f.n && f.n.id !== node.id);
                const real = feeders.filter((f) => options.tests || !isTestFile(f.n.file));
                part.feedersInTests = feeders.length - real.length;
                part.moreFeeders = Math.max(0, real.length - 4);
                const own = definition(node);
                if (own && node.kind !== "param") part.own = own;
                // Where each feeder is declared — and, when there's only one,
                // what it holds: `extension` is one of IMPORT_EXTENSIONS, which is
                // [".ts", ".tsx", …].
                part.feeders = real.slice(0, 4).map(({ e, n }) => {
                    // A parameter: where it's passed in. Anything else: where the source is declared.
                    const site = node.kind === "param" ? e.occurrences[0] ?? n : n;
                    return {
                        name: sourceName(e, n),
                        line: `${site.file === start.file ? "" : rel(site.file)}:${site.line}`,
                        holds: real.length === 1 ? definition(n) : undefined,
                    };
                });
            }
        }
    }

    /* ----------------------------------------------------------- the tree */

    // Fold test files away, counting what was folded.
    const prune = (t: Tree) => {
        t.children = t.children.filter((c) => {
            if (options.tests || !isTestFile(c.step.node.file)) return true;
            view.testHops++;
            return false;
        });
        t.children.forEach(prune);
    };
    prune(tree);

    // Already-shown markers say nothing new in a tree read top to bottom.
    const dropRevisits = (t: Tree) => {
        t.children = t.children.filter((c) => !c.step.revisited || c.step.via?.returned);
        t.children.forEach(dropRevisits);
    };
    dropRevisits(tree);

    // A branch reached twice in full (the same path from two places) is kept
    // once and labelled; the second time points back to it.
    const signature = new Map<Tree, string>();
    const sign = (t: Tree): string => {
        const sig = `${t.step.node.id}(${t.children.map(sign).join(",")})`;
        signature.set(t, sig);
        return sig;
    };
    sign(tree);
    const seen = new Map<string, number>();
    for (const [t, sig] of signature) if (t.children.length > 0) seen.set(sig, (seen.get(sig) ?? 0) + 1);
    const labels = new Map<string, string>();
    const printed = new Set<string>();
    const labelFor = (sig: string) => {
        if (!labels.has(sig)) labels.set(sig, String.fromCharCode(65 + (labels.size % 26)));
        return labels.get(sig)!;
    };

    // How far it reaches: distinct places, not hops.
    const places = new Set<string>();
    const files = new Set<string>();
    const count = (t: Tree) => {
        if (t !== tree && t.step.node.kind !== "function") places.add(t.step.node.id);
        files.add(t.step.node.file);
        t.children.forEach(count);
    };
    count(tree);
    view.reach = places.size === 0
        ? "nowhere further"
        : `${places.size} place${places.size === 1 ? "" : "s"} in ${files.size} file${files.size === 1 ? "" : "s"}`;

    /** One hop: what it is, where, and in what words. */
    const describeHop = (t: Tree, parentFile: string): Pick<Hop, "lead" | "name" | "where" | "detail" | "returned" | "line" | "returnLines"> => {
        const { node, via } = t.step;
        const fileTag = node.file === parentFile ? "" : `${rel(node.file)}`;
        const at = (line: number) => (node.kind === "global" ? "global" : `${fileTag}:${line}`);
        if (via?.returned) {
            const lineList = (via.returned.at ?? []).map((a) => `:${a.line}`).join(" ");
            const first = via.returned.at?.[0]?.line ?? node.line;
            const returnLines = (via.returned.at ?? []).map((a) => a.line);
            if (!backward) return { lead: "returned by", name: `${node.name}()`, where: `${fileTag}${lineList || `:${node.line}`}`, returned: true, line: first, returnLines };
            return { name: node.name, where: at(node.line), detail: `returned at ${lineList}`, returned: true, line: first, returnLines };
        }
        const edge = via?.edge;
        const o: Occurrence | undefined = edge?.occurrences[0];
        if (node.kind === "param" && !backward) {
            const owner = index.ownerOf.get(node.id);
            return { lead: "into", name: `${owner?.name ?? "?"}(${node.name})`, where: at(node.line), returned: false, line: node.line };
        }
        if (node.kind === "function") {
            return { name: `${node.name}()`, where: at(node.line), detail: backward ? "its result" : undefined, returned: false, line: node.line };
        }
        let detail: string | undefined;
        const loop = o && !backward ? loopSource(o.code) : undefined;
        if (loop) detail = `one of ${loop}`;
        else if (o?.change) detail = `= ${o.change}`;
        else if (o?.shape === "contained" && o.into !== undefined) detail = backward ? `holds it in .${o.into}` : `stored in .${o.into}`;
        else if (o?.shape === "part" && o.from === "[]") detail = backward ? "an element of it" : "= an element";
        else if (o?.shape === "part" && o.from !== undefined) detail = backward ? `its .${o.from}` : `= ….${o.from}`;
        if (!detail && o) {
            const rhs = rightSide(o.code, backward ? t.step.node.name : node.name) ?? rightSide(o.code, node.name);
            if (rhs) detail = `= ${rhs}`;
        }
        return { name: node.name, where: at(node.line), detail, returned: false, line: node.line };
    };

    /** Conditions worth showing: not already said further up this path, and
     *  only the innermost two — enough to say when, short enough to read. */
    const MAX_SHOWN = 2;
    let keys = 0;
    const build = (t: Tree, parentFile: string, said: Set<string>): Hop => {
        const sig = signature.get(t)!;
        const repeated = t.children.length > 0 && (seen.get(sig) ?? 0) > 1;
        const hop: Hop = {
            key: `h${keys++}`,
            node: t.step.node,
            ...describeHop(t, parentFile),
            inferred: t.step.inferred === true,
            conditions: [],
            repeat: repeated ? { label: labelFor(sig), again: printed.has(sig) } : undefined,
            hasChildren: t.children.length > 0,
            children: [],
        };
        const nextSaid = new Set(said);
        for (const site of hopSites(t.step)) {
            const fresh = site.when.filter((c) => !said.has(c)).slice(-MAX_SHOWN);
            site.when.forEach((c) => nextSaid.add(c));
            if (fresh.length === 0) continue;
            const which = t.step.via?.returned && (t.step.via.returned.at?.length ?? 0) > 1 ? `:${site.line} ` : "";
            hop.conditions.push({ which, when: fresh });
        }
        if (repeated && printed.has(sig)) return hop;
        if (repeated) printed.add(sig);
        hop.children = t.children.map((c) => build(c, t.step.node.file, nextSaid));
        return hop;
    };
    // The start is the header; its hops are the top level.
    view.hops = tree.children.map((c) => build(c, start.file, new Set()));
    return view;
}
