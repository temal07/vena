/**
 * The traversal: forward ("where does this value go?") or backward ("where
 * did it come from?"), across calls, keeping track of which call it is inside.
 */
import {
    DEFAULT_DEPTH, DEFAULT_MAX, MAX_CALL_DEPTH,
    type Direction, type Graph, type GraphEdge, type GraphIndex, type GraphNode,
    type Occurrence, type Returned, type TraceResult, type Via,
} from "./graph";

/** The calls whose result a function returns, as `file:offset` sites. The call
 *  sits inside the returning function, so its file is that function's file. */
function returnedCalls(fn: GraphNode, returned: Returned): CallSites {
    return new Set((returned.calls ?? []).map((call) => `${fn.file}:${call}`));
}

/** A graph written before `returns` said how a name was returned. */
function untold(returned: Returned): boolean {
    return returned.direct === undefined && returned.calls === undefined;
}

/* ------------------------------------------------------------- call matching */

/**
 * Call sites, each as `file:offset` of the call expression. engine.ts stamps the
 * offset on two kinds of use — an argument (`argOf`) and a callee (`resultOf`) —
 * and analyse.ts carries them onto the edge's occurrences. A set, because one
 * edge can gather the same argument → parameter pair from several calls.
 */
type CallSites = Set<string>;

function sitesOf(edge: GraphEdge, role: "argOf" | "resultOf"): CallSites {
    const sites: CallSites = new Set();
    for (const o of edge.occurrences) {
        if (o[role] !== undefined) sites.add(`${o.file}:${o[role]}`);
    }
    return sites;
}

/** The edge with only the occurrences `keep` accepts, or undefined if none
 *  do. One edge can gather several calls — `outer(inner(a))` and
 *  `outer(inner(b))` share `inner -> p` — and each occurrence pairs one
 *  inner call with one outer call. Matching one end of an edge has to carry
 *  only the occurrences it matched, or the other end gets every call. */
function narrowed(edge: GraphEdge, keep: (o: Occurrence) => boolean): GraphEdge | undefined {
    const occurrences = edge.occurrences.filter(keep);
    return occurrences.length > 0 ? { ...edge, occurrences } : undefined;
}

const atSite = (role: "argOf" | "resultOf", sites: CallSites) => (o: Occurrence) =>
    o[role] !== undefined && sites.has(`${o.file}:${o[role]}`);

/** Some use behind this edge is *not* an argument — a write inside the body
 *  such as `p = normalise(p)` — so it stays within whatever call we are in. */
function hasNonArgument(edge: GraphEdge): boolean {
    return edge.occurrences.some((o) => o.argOf === undefined);
}

/* ---------------------------------------------------------------- traversal */

export type TraverseOptions = {
    direction?: Direction;
    maxDepth?: number;
    maxNodes?: number;
    /** Follow only proven edges, dropping the inferred ones from gap 18. The
     *  answer becomes a guaranteed subset of the truth rather than a guess. */
    strict?: boolean;
};

export function traverse(
    graph: Graph,
    index: GraphIndex,
    start: GraphNode,
    options: TraverseOptions = {},
): TraceResult {
    const direction = options.direction ?? "forward";
    const maxDepth = options.maxDepth ?? DEFAULT_DEPTH;
    const maxNodes = options.maxNodes ?? DEFAULT_MAX;

    const strict = options.strict ?? false;

    const result: TraceResult = { steps: [], truncated: false, depthLimited: false };
    const visited = new Set<string>();
    const arrow = direction === "forward" ? "->" : "<-";

    /**
     * Calls the trace is currently inside, innermost last. A value that went
     * into a function through one call can only come back out through that
     * same call — without this, `sha1(data)` would trace into `createHash` and
     * back out to `sha256`'s result, because both call it. Entering a call
     * pushes; leaving it pops. An empty stack means the trace started inside
     * the function, so every caller is a real way out.
     *
     *   forward:  argument -> parameter pushes; `returned by` pops, and keeps
     *             only the function's edges at that call.
     *   backward: function -> its `returns` pushes the call we reached the
     *             function through; parameter <- argument pops, and keeps only
     *             the arguments at that call.
     */
    type Context = { fn: string; sites: CallSites }[];

    const keyOf = (sites: CallSites) => [...sites].sort().join(",");

    /**
     * Step into a call. Bounded two ways, because without a bound a recursive
     * function makes every pass a new context and the walk never revisits
     * anything — only the depth limit stopped it, and a large `--depth`
     * overflowed the stack. Re-entering a call already on the stack is
     * recursion and doesn't push again; past MAX_CALL_DEPTH the oldest call is
     * forgotten, so returning that far out falls back to every caller.
     */
    const enter = (context: Context, fn: string, sites: CallSites): Context => {
        const key = keyOf(sites);
        if (context.some((entry) => entry.fn === fn && keyOf(entry.sites) === key)) return context;
        const next = [...context, { fn, sites }];
        return next.length > MAX_CALL_DEPTH ? next.slice(1) : next;
    };
    /** The innermost call, if it is a call to `fn`. A different function's
     *  return or parameters say nothing about the call we are inside. */
    const innermostCallTo = (context: Context, fn: GraphNode | undefined) => {
        const top = context.at(-1);
        return fn && top?.fn === fn.id ? top.sites : undefined;
    };

    function walk(
        node: GraphNode,
        depth: number,
        note: string,
        inferred: boolean,
        context: Context,
        /** Forward: arrived at this function through its return — leave only by
         *  these calls, or by any of them (`"any"`) when no call was entered. */
        returnTo?: CallSites | "any",
        /** Backward: holding this function's result at these calls. */
        enteredBy?: CallSites,
        /**
         * The property of this node the value is under. Forward: what we
         * follow was stored under it (`{ authorizationURL: x }`), so it leaves
         * only through a read of that property or by the whole object moving
         * on. Backward: we are asking where that property came from.
         */
        held?: string,
        via?: Via,
    ): void {
        // Checked before emitting rather than after, so `maxNodes` is a hard cap
        // on lines produced and not merely on lines expanded.
        if (result.steps.length >= maxNodes) {
            result.truncated = true;
            return;
        }

        // The same node reached inside a different call is a different question,
        // so the context is part of what counts as visited.
        const key = [
            node.id,
            context.map((entry) => `${entry.fn}@${keyOf(entry.sites)}`).join(";"),
            returnTo === "any" ? "*" : returnTo ? keyOf(returnTo) : "",
            enteredBy ? keyOf(enteredBy) : "",
            held ?? "",
        ].join("|");
        if (visited.has(key)) {
            result.steps.push({ node, depth, note, revisited: true, inferred, via });
            return;
        }
        visited.add(key);
        result.steps.push({ node, depth, note, revisited: false, inferred, via });

        if (depth >= maxDepth) {
            result.depthLimited = true;
            return;
        }

        /**
         * Which occurrences of an edge the value can travel by, given the
         * property it is under, and the property it is under after. Grouped,
         * since one edge's occurrences can disagree.
         */
        const byProperty = (edge: GraphEdge): { edge: GraphEdge; held?: string }[] => {
            const groups = new Map<string, Occurrence[]>();
            for (const o of edge.occurrences) {
                let next: string | undefined;
                if (direction === "forward") {
                    if (held !== undefined) {
                        // Another property read out: not ours.
                        if (o.from !== undefined && o.from !== held) continue;
                        // Ours read out: the value itself. Stored again under
                        // another property: it is somewhere inside that one,
                        // which is as deep as we track.
                        // Something new computed from it (`\`${opts}\``, `f(opts)`
                        // through a call we can't see): no property of the new
                        // value is ours in particular, so follow all of it.
                        next = o.from === held || o.shape === "computed" ? undefined : o.into ?? held;
                    } else {
                        next = o.into;
                    }
                } else {
                    if (held !== undefined) {
                        // Something stored under another property: not where ours came from.
                        if (o.into !== undefined && o.into !== held) continue;
                        // Computed from the source: all of it may have gone in.
                        next = o.into === held || o.from !== undefined || o.shape === "computed" ? undefined : held;
                    } else {
                        next = o.from;
                    }
                }
                const key = next ?? "";
                (groups.get(key) ?? groups.set(key, []).get(key)!).push(o);
            }
            return [...groups].map(([key, occurrences]) => ({ edge: { ...edge, occurrences }, held: key === "" ? undefined : key }));
        };

        const follow = (edge: GraphEdge, nextContext: Context) => {
            for (const group of byProperty(edge)) followOne(group.edge, nextContext, group.held);
        };

        /** One hop's label: what arrives, which property, and what changed it. */
        const tagsOf = (edge: GraphEdge): string => {
            const tags = new Set<string>();
            for (const o of edge.occurrences) {
                const shape = o.shape ?? "same";
                if (shape === "same") continue;
                const key = shape === "contained" ? o.into : shape === "part" ? o.from : undefined;
                tags.add(`${shape}${key !== undefined ? ` .${key}` : ""}${o.change ? `: ${o.change}` : ""}`);
            }
            return tags.size > 0 ? ` [${[...tags].join(" | ")}]` : "";
        };

        const followOne = (edge: GraphEdge, nextContext: Context, nextHeld: string | undefined) => {
            if (strict && edge.inferred) return;
            const next = index.byId.get(direction === "forward" ? edge.target : edge.source);
            if (!next) return;
            const at = edge.occurrences[0];
            // What arrives by this hop — the value itself unlabelled.
            const shaped = `${arrow}${tagsOf(edge)}`;
            const label = at ? `${shaped} via \`${at.code}\` ` : `${shaped} `;
            if (direction === "forward") {
                // An argument entering a parameter enters that call. The same
                // edge can also hold a write inside the body, which doesn't.
                const owner = next.kind === "param" ? index.ownerOf.get(next.id) : undefined;
                const entering = owner ? sitesOf(edge, "argOf") : new Set<string>();
                if (owner && entering.size > 0) {
                    walk(next, depth + 1, label, edge.inferred === true, enter(nextContext, owner.id, entering), undefined, undefined, nextHeld, { edge });
                }
                if (entering.size === 0 || hasNonArgument(edge)) {
                    walk(next, depth + 1, label, edge.inferred === true, nextContext, undefined, undefined, nextHeld, { edge });
                }
            } else {
                const results = next.kind === "function" ? sitesOf(edge, "resultOf") : undefined;
                walk(next, depth + 1, label, edge.inferred === true, nextContext,
                    undefined, results && results.size > 0 ? results : undefined, nextHeld, { edge });
            }
        };

        // Direct flow: the same edge set read from whichever end we are walking.
        if (direction === "forward") {
            const edges = index.outgoing.get(node.id) ?? [];
            for (const edge of edges) {
                // Back out of a call: only the result of the call we went in
                // through, and only the uses of that result — not the outer
                // calls other results on the same edge were passed to.
                const kept = returnTo && returnTo !== "any" ? narrowed(edge, atSite("resultOf", returnTo)) : edge;
                if (kept) follow(kept, context);
            }
        } else {
            const edges = index.incoming.get(node.id) ?? [];
            const inCall = node.kind === "param" ? innermostCallTo(context, index.ownerOf.get(node.id)) : undefined;
            if (inCall) {
                // Writes inside the body stay in this call; arguments leave it,
                // and only the ones at the call we came in through are real.
                // Each path carries only its own occurrences, so a matched
                // argument doesn't bring along the inner calls of the others.
                for (const edge of edges) {
                    const body = narrowed(edge, (o) => o.argOf === undefined);
                    if (body) follow(body, context);
                    const argument = narrowed(edge, atSite("argOf", inCall));
                    if (argument) follow(argument, context.slice(0, -1));
                }
            } else {
                for (const edge of edges) follow(edge, context);
            }
        }

        // Interprocedural flow. Forward: the value leaves through the return of
        // any function that hands it back, so continue from that function's own
        // outgoing edges. Backward: we are standing on a function, so what fed it
        // is whatever it returns — read straight off the node.
        //
        // What we hold decides which returns apply. `return v` hands back `v`;
        // `return f(x)` hands back the result of that one call, not `f`. Holding
        // a call's result (we just left it), only a return of that call counts —
        // without this, `return down(n - 1)` let a value leave the outer call
        // and then leave again, to every caller. Starting on a function means
        // "where do its results go", so every return of it counts there.
        // Leaving a function the trace started inside (no call to match) means
        // holding its result from every call, so a return of any call counts —
        // but not `return f`, which hands back the function, not a result.
        if (direction === "forward") {
            for (const { fn, returned } of index.returnedBy.get(node.id) ?? []) {
                const applies =
                    untold(returned) ? true :
                    returnTo === "any" ? returnedCalls(fn, returned).size > 0 :
                    returnTo ? [...returnTo].some((site) => returnedCalls(fn, returned).has(site)) :
                    depth === 0 && node.kind === "function" ? true :
                    returned.direct === true;
                if (!applies) continue;
                const inCall = innermostCallTo(context, fn);
                // `return v.a`: the result is `.a` of v. Holding `.a`, the
                // result is what we hold; holding another property, it stays
                // in v and is not handed back.
                if (returned.from !== undefined && held !== undefined && held !== returned.from) continue;
                // `return { a: v }`: the result holds v under `.a` — and what
                // was under a property of v, somewhere inside `.a`.
                const nextHeld = returned.into ?? (returned.from !== undefined ? undefined : held);
                walk(fn, depth + 1, "-> returned by ", false, inCall ? context.slice(0, -1) : context, inCall ?? "any", undefined, nextHeld, { returned });
            }
        } else if (node.kind === "function" && node.returns) {
            // Reached through a call's result: its returns are inside that call.
            // Reached any other way (`const g = fn`), there is no call to be in.
            const inner = enteredBy ? enter(context, node.id, enteredBy) : context;
            for (const returned of node.returns) {
                const next = index.byId.get(`${returned.file}:${returned.start}`);
                if (!next) continue;
                // `return { a: v }`: v is where `.a` came from, not `.b`; asked
                // about `.a` or the whole result, it is v itself.
                if (returned.into !== undefined && held !== undefined && held !== returned.into) continue;
                // `return v.a`: what came back is `.a` of v, whichever part
                // of the result we were asked about.
                const nextHeld = returned.from ?? (returned.into !== undefined ? undefined : held);
                // `return f(x)`: what came back is f's result at that call, so f
                // is entered through it. `return v` (or an older graph): v itself.
                const calls = returnedCalls(node, returned);
                if (calls.size > 0) walk(next, depth + 1, "<- returns ", false, inner, undefined, calls, nextHeld, { returned });
                if (calls.size === 0 || returned.direct || untold(returned)) walk(next, depth + 1, "<- returns ", false, inner, undefined, undefined, nextHeld, { returned });
            }
        }
    }

    walk(start, 0, "", false, []);
    return result;
}
