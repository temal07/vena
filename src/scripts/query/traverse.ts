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

/** Properties a value is under, outermost first: `["auth", "url"]`. */
type Path = readonly string[];

/** How many properties deep a trace tracks. Deeper ones are dropped from the
 *  inside, which follows more of the object, never less. */
const MAX_HELD = 4;

/** The properties an occurrence reads, outermost first (`env.ADMIN_EMAILS`). */
function readOf(o: Occurrence): string[] {
    return o.fromPath !== undefined ? o.fromPath.split(".") : [o.from!];
}

/**
 * What is left of `held` after reading `keys` out: undefined when the read
 * takes another property (not ours). Reading deeper than we hold takes a part
 * of ours, so all of what comes out is followed.
 */
function peeled(held: Path, keys: readonly string[]): Path | undefined {
    const n = Math.min(held.length, keys.length);
    // `[]`, an element, read or stored: it could be any one property.
    for (let i = 0; i < n; i++) if (held[i] !== keys[i] && held[i] !== "[]" && keys[i] !== "[]") return undefined;
    return held.slice(n);
}

/** A stored-under path as the graph writes it: `top.mid`, or `top.*` when a
 *  computed key follows `.top`. */
type Into = { keys: string[]; open: boolean };

function parseInto(path: string): Into {
    const keys = path.split(".");
    const open = keys[keys.length - 1] === "*";
    return { keys: open ? keys.slice(0, -1) : keys, open };
}

const intoOf = (o: Occurrence): Into => parseInto(o.intoPath ?? o.into!);

/** `held`, stored under `into`: inside an open path, all of what is under its
 *  known part. */
function wrapped(into: Into, held: Path): Path {
    return into.open ? into.keys.slice(0, MAX_HELD) : wrappedAll(into.keys, held);
}

/** Where `held` came from, if it was stored under `into`: undefined when it
 *  was another property; anything, past an open path's known part. */
function unwrapped(held: Path, into: Into): Path | undefined {
    // Stored as an element (`m.set(k, v)`, `xs.push(v)`): an element is at a
    // position or an unknown key, never at a named property of the collection.
    // Asked for `.run` of a Map, `[]` matched it as any one property, and `v`
    // was taken whole — so `m.get(k).run(x)`, reached through a return that
    // keeps what we hold, looked like a call of v itself.
    for (let i = 0; i < Math.min(held.length, into.keys.length); i++) {
        if (into.keys[i] === "[]" && held[i] !== "[]" && !/^\d+$/.test(held[i]!)) return undefined;
    }
    const rest = peeled(held, into.keys);
    if (rest === undefined) return undefined;
    return into.open && held.length > into.keys.length ? [] : rest;
}

/** `held`, stored under each of `keys`, outermost first. */
function wrappedAll(keys: readonly string[], held: Path): Path {
    return [...keys, ...held].slice(0, MAX_HELD);
}

/** Returned values, each way it is handed back; see `Binding.returns`. */
type Way = NonNullable<Returned["ways"]>[number];
const waysOf = (returned: Returned): Way[] => returned.ways ?? [{}];

/** Distinct paths, once each. */
function distinct(paths: Path[]): Path[] {
    const seen = new Map<string, Path>();
    for (const p of paths) seen.set(p.join("\u0000"), p);
    return [...seen.values()];
}

/**
 * Forward: holding `held` of a returned value, what of the result holds it,
 * once per way it is returned. `return v.a`: holding `.a`, the result is what
 * was under it; holding another property, it stays in v. `return { a: v }`:
 * the result holds v, and all under it, at `.a`. Computed from v
 * (`return v.items.filter(…)`), it is taken to keep v's properties, as a
 * return always was: following all of it lost what `.a` was held through
 * `reduce` and the like, and reached every field of the result.
 */
function heldOut(returned: Returned, held: Path): Path[] {
    return distinct(waysOf(returned).flatMap((way): Path[] => {
        const from = way.from?.split(".");
        const rest = from ? peeled(held, from) : held;
        if (rest === undefined) return [];
        return [way.into !== undefined ? wrapped(parseInto(way.into), rest) : rest];
    }));
}

/**
 * Backward: asked about `held` of the result, what of the returned value it
 * came from, once per way. `return { a: v }`: `.a.k` came from `.k` of v,
 * `.b` not from v at all. `return v.a`: `.k` came from `.a.k` of v.
 */
function heldIn(returned: Returned, held: Path): Path[] {
    return distinct(waysOf(returned).flatMap((way): Path[] => {
        const rest = way.into !== undefined ? unwrapped(held, parseInto(way.into)) : held;
        if (rest === undefined) return [];
        const from = way.from?.split(".");
        return [from ? wrappedAll(from, rest) : rest];
    }));
}

/* ---------------------------------------------------------------- traversal */

export type TraverseOptions = {
    direction?: Direction;
    maxDepth?: number;
    maxNodes?: number;
    /** Follow only proven edges, dropping the inferred ones from gap 18. The
     *  answer becomes a guaranteed subset of the truth rather than a guess. */
    strict?: boolean;
    /** Start holding these properties of the start node (see `held`). */
    held?: Path;
    /**
     * Backward only: looking for the functions the start can be, not for
     * values. A function is entered only through a call's result, so every
     * function reached any other way is the value itself, and its steps say
     * so (`TraceStep.asValue`).
     */
    functionValues?: boolean;
    /** With `functionValues`: past the held properties, any property is the
     *  value (`handlers[k]`), so a function stored under one counts. */
    openEnded?: boolean;
    /**
     * With `functionValues` and `strict`: still take an inferred hop that
     * comes straight from a function, held whole. That is one of our
     * functions handed to a call we can't see into, whose result we hold
     * (`const C = wrap(fn)`): the result may be that function, or one that
     * calls it, so it is a candidate — a guess, and its step says so
     * (`inferred`). Only that last hop: a function reached through
     * inferred hops before it would be a guess built on a guess.
     */
    passedThrough?: boolean;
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
    const functionValues = options.functionValues ?? false;

    const result: TraceResult = { steps: [], truncated: false, depthLimited: false };
    const visited = new Map<string, Path[]>();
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
         * The properties of this node the value is under, outermost first.
         * Forward: what we follow was stored under them (`{ auth: { url: x } }`
         * holds x at auth.url), so it leaves only through a read of them or by
         * the whole object moving on. Backward: we are asking where they came
         * from. Empty: the node itself.
         */
        held: Path = [],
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
        ].join("|");
        // Following `.a` of a node already follows all under it: `.a.b` there
        // is nothing new. A path is visited when it, or one it starts with, was.
        const paths = visited.get(key);
        if (paths?.some((p) => p.length <= held.length && p.every((k, i) => held[i] === k))) {
            result.steps.push({ node, depth, note, revisited: true, inferred, via });
            return;
        }
        if (paths) paths.push(held);
        else visited.set(key, [held]);
        result.steps.push({ node, depth, note, revisited: false, inferred, via,
            ...(functionValues && node.kind === "function" && held.length === 0 && !enteredBy && !node.getter && node.name !== "constructor" && { asValue: true as const }) });

        if (depth >= maxDepth) {
            result.depthLimited = true;
            return;
        }

        /**
         * Which occurrences of an edge the value can travel by, given the
         * property it is under, and the property it is under after. Grouped,
         * since one edge's occurrences can disagree.
         */
        /** `passedThrough`'s hop: inferred, straight from a function, ours whole.
         *  Gap 18 marks what an unknown call makes of its arguments computed,
         *  since mostly it is something new; here it is the guess that it isn't.
         *  Not for a function that went in or came out only in part (`piece`):
         *  `withConfig({ check: fn })` doesn't return `check`, nor is `a` of
         *  `const { a } = api(fn)` the `fn`. */
        const passedOn = (edge: GraphEdge): boolean =>
            options.passedThrough === true && strict && functionValues && direction === "backward" && held.length === 0 &&
            edge.inferred === true && index.byId.get(edge.source)?.kind === "function";

        const byProperty = (edge: GraphEdge): { edge: GraphEdge; held: Path }[] => {
            const groups = new Map<string, { held: Path; occurrences: Occurrence[] }>();
            for (const o of edge.occurrences) {
                let next: Path | undefined;
                if (direction === "forward") {
                    // Something new computed from it (`\`${opts}\``, `f(opts)`
                    // through a call we can't see): no property of the new
                    // value is ours in particular, so follow all of it —
                    // unless it read another property than ours (`opts.retries * 2`).
                    if (o.shape === "computed") {
                        const ours = o.from === undefined || peeled(held, readOf(o)) !== undefined;
                        // `{ k: a + b }`: the new value is under `.k`.
                        next = !ours ? undefined : o.into !== undefined ? wrapped(intoOf(o), []) : [];
                    } else {
                        // A read of properties: peel ours off, or not ours.
                        const rest = o.from !== undefined ? peeled(held, readOf(o)) : held;
                        // Stored under a property: ours is inside it.
                        if (rest !== undefined) next = o.into !== undefined ? wrapped(intoOf(o), rest) : rest;
                    }
                } else if (functionValues && (o.resultOf !== undefined || o.shape === "result") && index.byId.get(edge.source)?.kind !== "function") {
                    // What a call through a value gives back (`new schema.make()`,
                    // `h.fn(x)`) is not that value: its functions, once found,
                    // bring their own results here (function-values.ts).
                    continue;
                } else if (functionValues && (o.shape === "computed" || (o.into !== undefined && held.length === 0 && !options.openEnded)) &&
                    !(passedOn(edge) && o.into === undefined && o.from === undefined && !o.piece)) {
                    // Looking for the function the value is: something
                    // computed isn't one passed along, and a function stored
                    // in an object is a part of it, not the object — except
                    // a function's own guessed hop (`passedThrough`).
                    continue;
                } else {
                    // Stored under a property: where ours came from only if it
                    // is that one.
                    const rest = o.into !== undefined ? unwrapped(held, intoOf(o)) : held;
                    if (rest !== undefined) {
                        // Computed from the source: all of what it read may have gone in.
                        if (o.shape === "computed") next = o.from !== undefined ? wrappedAll(readOf(o), []) : [];
                        // Read out of the source: ours is under those properties of it.
                        else next = o.from !== undefined ? wrappedAll(readOf(o), rest) : rest;
                    }
                }
                if (next === undefined) continue;
                const key = next.join("\u0000");
                const group = groups.get(key) ?? groups.set(key, { held: next, occurrences: [] }).get(key)!;
                group.occurrences.push(o);
            }
            return [...groups.values()].map(({ held, occurrences }) => ({ edge: { ...edge, occurrences }, held }));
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

        const followOne = (edge: GraphEdge, nextContext: Context, nextHeld: Path) => {
            const next = index.byId.get(direction === "forward" ? edge.target : edge.source);
            if (!next) return;
            if (strict && edge.inferred && !(passedOn(edge) && nextHeld.length === 0)) return;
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
                for (const nextHeld of heldOut(returned, held)) {
                    walk(fn, depth + 1, "-> returned by ", false, inCall ? context.slice(0, -1) : context, inCall ?? "any", undefined, nextHeld, { returned });
                }
            }
        } else if (node.kind === "function" && node.returns && !(functionValues && !enteredBy)) {
            // Reached through a call's result: its returns are inside that call.
            // Reached any other way (`const g = fn`), there is no call to be in.
            const inner = enteredBy ? enter(context, node.id, enteredBy) : context;
            for (const returned of node.returns) {
                const next = index.byId.get(`${returned.file}:${returned.start}`);
                if (!next) continue;
                // `return f(x)`: what came back is f's result at that call, so f
                // is entered through it. `return v` (or an older graph): v itself.
                const calls = returnedCalls(node, returned);
                for (const nextHeld of heldIn(returned, held)) {
                    if (calls.size > 0) walk(next, depth + 1, "<- returns ", false, inner, undefined, calls, nextHeld, { returned });
                    if (calls.size === 0 || returned.direct || untold(returned)) walk(next, depth + 1, "<- returns ", false, inner, undefined, undefined, nextHeld, { returned });
                }
            }
        }
    }

    walk(start, 0, "", false, [], undefined, undefined, options.held ?? []);
    return result;
}
