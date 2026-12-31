/**
 * Calls made through a value — `h.fn(x)`, `f(v)` with `f` a parameter,
 * `this.handler(v)`, `handlers[k](x)` — reach whichever functions that value
 * can hold. Which those are is a trace of its own, so it waits for the whole
 * graph: trace the callee back to the functions that flow into it, then send
 * each argument to their parameters and their results to where the call's
 * result goes. One function found makes the call proven; several make every
 * edge they get inferred, since any one call reaches only one of them.
 *
 * Until then each argument waits in a slot node, and also passes through to
 * wherever the call's value goes, the way an unknown call's does (gap 18).
 * That guess is dropped for a call that found its functions. Slots never
 * reach the finished graph.
 */
import { argLanding, argTargets, SLOT_BASE, strongerShape } from "../engine";
import { relative } from "node:path";
import { indexGraph } from "../query/graph";
import { isTestFile } from "./files";
import { traverse } from "../query/traverse";
import type { Binding, Graph, GraphEdge, GraphNode, Occurrence, ValueCall } from "../types";

/** More functions than this at one call: too vague to be worth an edge each. */
const MAX_FUNCTIONS = 20;
/** Rounds of resolving: a function found by one call can be what another is
 *  handed (a callback passed through a callback). */
const MAX_ROUNDS = 3;
/** How far back to look for the functions: past this, a match is more likely
 *  a coincidence of paths than the value itself. */
const DEPTH = 12;
const NODES = 1000;

const idOf = (b: { file: string; start: number }) => `${b.file}:${b.start}`;

export function functionValues(
    graph: Graph,
    calls: ValueCall[],
    realOf: (holder: Binding) => Binding | undefined,
): { resolved: number; unresolved: number } {
    const calledFrom = calleeEdges(graph, calls, realOf);
    let pending = calls;
    let resolved = 0;
    const done = new Set<ValueCall>();
    let changed: string[] | undefined;      // ends of the last round's new edges
    for (let round = 0; round < MAX_ROUNDS && pending.length > 0; round++) {
        const index = indexGraph(graph);
        // First every function; after, only what the new edges can reach.
        const reachable = reachedFrom(index, changed ?? graph.nodes.filter((n) => n.kind === "function").map((n) => n.id));
        // Many calls share a callee (`res.json`, `props.onChange`): one trace each.
        const memo = new Map<string, GraphNode[]>();
        // `return h.fn(x)`: the functions returning each slot.
        const returnsTo = new Map<string, GraphNode[]>();
        for (const node of graph.nodes) {
            for (const r of node.returns ?? []) {
                if (r.start < SLOT_BASE) continue;
                const list = returnsTo.get(idOf(r));
                if (list) list.push(node); else returnsTo.set(idOf(r), [node]);
            }
        }
        const added: GraphEdge[] = [];
        const next: ValueCall[] = [];
        for (const call of pending) {
            const holder = call.holder.kind === "import" ? realOf(call.holder) : call.holder;
            const start = holder ? index.byId.get(idOf(holder)) : undefined;
            const memoKey = start ? `${start.id}|${call.path.join(".")}${call.open ? ".*" : ""}` : "";
            let found = start && reachable.has(start.id) ? memo.get(memoKey) : [];
            if (found === undefined) {
                found = functionsOf(graph, index, start!, call.path, call.open === true);
                memo.set(memoKey, found);
            }
            const reaches = withinReach(graph.root, call, found);
            if (reaches.length === 0) {
                next.push(call);
                continue;
            }
            const some = reaches.length < found.length;
            added.push(...wire(index, returnsTo, call, reaches, some));
            // Wired to some of its functions, the call can still be any other:
            // its guess stays. It still counts as resolved, since it is wired.
            if (!some) done.add(call);
            resolved++;
        }
        if (added.length === 0) break;
        merge(graph, added);
        changed = [...new Set(added.flatMap((e) => [e.target]))];
        pending = next;
    }
    // The guesses of calls that found their functions go; slots go entirely.
    const slots = new Set(graph.nodes.filter((n) => n.kind === "slot").map((n) => n.id));
    const guessed = new Set([...done].map((c) => `${c.file}:${c.call}`));
    graph.edges = graph.edges.flatMap((edge) => {
        if (slots.has(edge.source) || slots.has(edge.target)) return [];
        const kept = edge.occurrences.filter((o) => o.fallbackOf === undefined || !guessed.has(`${o.file}:${o.fallbackOf}`));
        for (const o of kept) delete o.fallbackOf;
        return kept.length === 0 ? [] : [{ ...edge, occurrences: kept }];
    });
    graph.nodes = graph.nodes.filter((n) => !slots.has(n.id));
    for (const node of graph.nodes) {
        if (!node.returns) continue;
        // `return this.cb(x)`: the function hands back what calling cb gives,
        // so cb is returned at that call, as `return cb(x)` returns cb.
        node.returns = node.returns.flatMap((r) => {
            if (!slots.has(idOf(r))) return [r];
            const holder = calledFrom.get(idOf(r));
            return holder ? [{ ...r, name: holder.name, file: holder.file, start: holder.start }] : [];
        });
    }
    return { resolved, unresolved: calls.length - resolved };
}

/**
 * What a call through a value gives back depends on which function the value
 * held, so the value is a source of the result: `this.getPath(req)` is
 * computed by whatever was stored in `getPath`, and a trace back from the
 * result has to reach where that was set. `f(x)` with `f` a parameter gets
 * this from the use of `f` at the call; a field, or a property of an object,
 * is no use of that kind, and its call left only a slot. So each holder gets
 * the slot's edges as its own, marked as the call's result, found or not.
 * Added before the functions are looked for, so a result passed straight to
 * another call through a value (`c.json(this.render(x))`) is wired into that
 * call's parameters with the rest of its argument.
 *
 * Only when the holder is the value called (`this.cb`, an instance's field):
 * in `h.fn(x)`, `s.lastIndexOf(c)`, h and s are the call's receiver, whose
 * read already says what reaches the result — something computed from it, or
 * nothing at all. Returns: the holder of each result slot, for
 * `return this.cb(x)`.
 */
function calleeEdges(graph: Graph, calls: ValueCall[], realOf: (holder: Binding) => Binding | undefined): Map<string, Binding> {
    const index = indexGraph(graph);
    const holders = new Map<string, Binding>();
    const added: GraphEdge[] = [];
    for (const call of calls) {
        if (!call.result || call.path.length > 0 || call.open) continue;
        const holder = call.holder.kind === "import" ? realOf(call.holder) : call.holder;
        if (!holder || !index.byId.has(idOf(holder))) continue;
        holders.set(idOf(call.result), holder);
        for (const edge of index.outgoing.get(idOf(call.result)) ?? []) {
            // Stored under a key or computed further on, it still is.
            const occurrences = edge.occurrences.map((o): Occurrence => ({ ...o, resultOf: call.call, shape: strongerShape(o.shape, "result") }));
            added.push({ source: idOf(holder), target: edge.target, occurrences, ...(edge.inferred && { inferred: true }) });
        }
    }
    merge(graph, added);
    return holders;
}

/**
 * Every node `seeds` can reach by proven edges, ignoring properties and calls:
 * more than any trace finds, so a callee outside it has nothing new to find, and
 * no trace is spent on it. Seeded with every function, it is where function
 * values can go; with the last round's new edge ends, where they newly can. A
 * function moves on as a value by its uses that aren't calls, and as a result
 * from any function returning it.
 */
function reachedFrom(index: ReturnType<typeof indexGraph>, seeds: string[]): Set<string> {
    const seen = new Set<string>();
    const queue: { id: string; asResult: boolean }[] = [];
    const add = (id: string, asResult: boolean) => {
        const key = asResult ? `${id}|r` : id;
        if (seen.has(key)) return;
        seen.add(key);
        queue.push({ id, asResult });
    };
    for (const id of seeds) add(id, false);
    while (queue.length > 0) {
        const { id, asResult } = queue.pop()!;
        const node = index.byId.get(id);
        const fn = node?.kind === "function" && !asResult;
        for (const edge of index.outgoing.get(id) ?? []) {
            if (edge.inferred) continue;
            if (fn && edge.occurrences.every((o) => o.resultOf !== undefined)) continue;
            add(edge.target, false);
        }
        for (const { fn: by } of index.returnedBy.get(id) ?? []) add(by.id, true);
    }
    const ids = new Set<string>();
    for (const key of seen) ids.add(key.endsWith("|r") ? key.slice(0, -2) : key);
    return ids;
}


/** The functions `start` can be at `path`: traced back, entering none of them. */
function functionsOf(graph: Graph, index: ReturnType<typeof indexGraph>, start: GraphNode, path: string[], open: boolean): GraphNode[] {
    const trace = traverse(graph, index, start, {
        direction: "backward", maxDepth: DEPTH, maxNodes: NODES, held: path, functionValues: true, openEnded: open, strict: true,
    });
    const found = new Map<string, GraphNode>();
    for (const step of trace.steps) {
        if (step.asValue && step.depth > 0) found.set(step.node.id, step.node);
    }
    return [...found.values()];
}

/**
 * The functions a call is wired to: all it can be, up to MAX_FUNCTIONS. Past
 * that, a call outside the tests is wired to the ones outside them when they
 * alone are few enough — Hono's `onError(err, c)` can be its own default
 * handler or any of the dozens a test file installs, and the tests' are no
 * reason to lose the one the app has. None, when even those are too many.
 */
function withinReach(root: string, call: ValueCall, found: GraphNode[]): GraphNode[] {
    if (found.length <= MAX_FUNCTIONS) return found;
    if (isTestFile(relative(root, call.file))) return [];
    const ours = found.filter((fn) => !isTestFile(relative(root, fn.file)));
    return ours.length <= MAX_FUNCTIONS ? ours : [];
}

/** The edges `call` gets now that it reaches `functions`; `some`: there are
 *  others it can reach too, so even one is a guess. */
function wire(index: ReturnType<typeof indexGraph>, returnsTo: Map<string, GraphNode[]>, call: ValueCall, functions: GraphNode[], some = false): GraphEdge[] {
    const inferred = functions.length > 1 || some;
    const edges: GraphEdge[] = [];
    // Each argument, from wherever it came, into each function's parameter.
    for (const arg of call.args) {
        const into = index.incoming.get(idOf(arg.slot)) ?? [];
        for (const fn of functions) {
            const params = argTargets(fn, arg.argIndex, arg.key) ?? [];
            for (const param of params) {
                const how = argLanding(fn, arg.argIndex, arg.key, param);
                for (const edge of into) {
                    const occurrences = edge.occurrences.map((o): Occurrence => {
                        const out: Occurrence = { ...o, argOf: call.call };
                        if (how.shape && how.shape !== "same") out.shape = how.shape;
                        if (how.into !== undefined) out.into = how.into;
                        if (how.from !== undefined) out.from = how.from;
                        return out;
                    });
                    edges.push({ source: edge.source, target: idOf(param), occurrences, ...((inferred || edge.inferred) && { inferred: true }) });
                }
            }
        }
    }
    // What it gives back: from each function, wherever the call's result went.
    // `h.fn(x)` held it in a slot; `f(x)` as a use of `f` at the call.
    const holderId = idOf(call.holder);
    const out = call.result
        ? index.outgoing.get(idOf(call.result)) ?? []
        : (index.outgoing.get(holderId) ?? []).flatMap((edge) => {
            const at = edge.occurrences.filter((o) => o.resultOf === call.call);
            return at.length > 0 ? [{ ...edge, occurrences: at }] : [];
        });
    for (const fn of functions) {
        for (const edge of out) {
            edges.push({ source: fn.id, target: edge.target, occurrences: edge.occurrences.map((o) => ({ ...o, resultOf: call.call })),
                ...((inferred || edge.inferred) && { inferred: true }) });
        }
    }
    // `return h.fn(x)`: the function returns what each of them does.
    if (call.result) {
        const slot = idOf(call.result);
        for (const node of returnsTo.get(slot) ?? []) {
            const returned = node.returns?.filter((r) => idOf(r) === slot) ?? [];
            for (const r of returned) {
                for (const fn of functions) node.returns!.push({ ...r, name: fn.name, file: fn.file, start: fn.start });
            }
        }
    }
    return edges;
}

/** Add `added` to the graph, folding each into an edge it shares ends with. */
function merge(graph: Graph, added: GraphEdge[]): void {
    const byKey = new Map(graph.edges.map((e) => [`${e.source}->${e.target}`, e]));
    for (const edge of added) {
        const key = `${edge.source}->${edge.target}`;
        const seen = byKey.get(key);
        if (!seen) {
            const shapes = new Set(edge.occurrences.map((o) => o.shape ?? "same"));
            const [only] = shapes;
            if (shapes.size === 1 && only !== "same") edge.shape = only;
            byKey.set(key, edge);
            graph.edges.push(edge);
            continue;
        }
        seen.occurrences.push(...edge.occurrences);
        // One proven way in makes the edge proven, as in step 4.
        if (seen.inferred && !edge.inferred) delete seen.inferred;
    }
}
