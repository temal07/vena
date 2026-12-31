/**
 * Calls connected once the whole file has been walked, when every function,
 * method and field it could reach is known.
 */
import type { TSESTree } from "@typescript-eslint/typescript-estree";
import { isAbsolute } from "path";
import { KNOWN_GLOBALS } from "../globals";
import type { Binding, Results, ValueCall } from "../types";
import { elementStore, resolveSite, valueCalleeOf } from "./classes";
import { argLanding, argTargets } from "./params";
import { lookup } from "./scope";
import { carryLanding, ELEMENT, landed, throughUnknownCall, withShape } from "./shapes";
import { type CallSite, type Feed, state } from "./state";
import { trace } from "./trace-hook";
import { attachUse, feedOf } from "./uses";


/**
 * Gap 19: answer every call that deferred its callee, now that every scope in
 * the file is complete, and rewrite the placeholders its arguments were
 * stamped with.
 *
 * A placeholder can resolve to another placeholder. In `later(unknown(z))` both
 * calls defer: `z` feeds unknown's placeholder, whose fallback is later's
 * placeholder, which in turn becomes later's parameter. So answers are
 * collected first and expanded recursively afterwards. That can't cycle — a
 * fallback is captured before its own call's placeholder exists, so it only
 * ever points outward. Passing through a fallback marks everything beneath it
 * inferred, the same as gap 18 does when the walk passes through directly.
 */
/** Slot offsets start past any file's length, so no node of the source has one. */
export const SLOT_BASE = 1_000_000_000;

/** An argument passing through a call we can't see into reaches its targets
 *  only in part: as one property of an object argument (`f({ k: x })`), or
 *  in one part of the result (`const { a } = f(x)`, `f(x).a`). */
const pieceOf = (call: { site: CallSite; key?: string }): boolean => call.key !== undefined || call.site.partial === true;

/** `this.logger.warn`, `mailer.send`, `warn`: the callee as written, when short. */
function calleeText(site: CallSite): string {
    const receiver = site.receiver;
    if (!receiver) return site.name;
    if (receiver.kind === "this") return `this.${site.name}`;
    if (receiver.kind === "name") return `${receiver.name}.${site.name}`;
    const path = memberPath(receiver.node);
    return path ? `${path}.${site.name}` : site.name;
}

function memberPath(node: TSESTree.Node): string | undefined {
    if (node.type === "Identifier") return node.name;
    if (node.type === "ThisExpression") return "this";
    if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
        const object = memberPath(node.object);
        return object && `${object}.${node.property.name}`;
    }
    return undefined;
}

/**
 * One property of an object-literal argument (gap 26) that finds no
 * parameter: where it ends holds it under its key — `mailer.send({ to: user.email })`
 * ends with the email at `.to`, not as the call's whole argument. What it
 * passes through to gets no key: `res = fetch(url, { body })` is computed from
 * the request, not stored under `.body` (that hid `res.json()` from a trace).
 */
function underKey(key: string | undefined, feeds: Feed[]): Feed[] {
    if (key === undefined) return feeds;
    return feeds.map((fed) => {
        const inner = fed.intoPath ?? fed.into;
        const out: Feed = { ...fed, shape: fed.shape === "computed" ? "computed" : "contained", into: key };
        if (inner !== undefined) out.intoPath = `${key}.${inner}`;
        else delete out.intoPath;
        return out;
    });
}

export function resolvePendingCalls(results: Results, fieldAnswers: Map<number, Feed[]>): void {
    if (
        state.pendingCalls.length === 0 && state.pendingCallees.length === 0 && state.pendingTargets.length === 0 &&
        fieldAnswers.size === 0 && state.pendingForeignWrites.length === 0 && results.deferredMemberReads.length === 0
    ) return;

    // Field writes (gap 20) are answered already; their placeholders are
    // rewritten by the same pass as everything else.
    const answers = new Map<number, Feed[]>(fieldAnswers);
    const deferred: { entry: Results["deferredCallFeeds"][number]; fallback: Binding[]; site: CallSite; slot?: Binding; call?: number }[] = [];
    // A call we can't see into whose result goes nowhere: where its arguments
    // end, one node per call (see endFor).
    const ends = new Map<CallSite, Binding>();
    // Calls through a value, by call: found here, answered in analyse.
    const valueCalls = new Map<number, ValueCall | null>();
    const valueCallAt = (site: Parameters<typeof valueCalleeOf>[0]): ValueCall | undefined => {
        let found = valueCalls.get(site.start);
        if (found === undefined) {
            const holder = valueCalleeOf(site);
            found = holder ? { file: state.currentFile, call: site.start, ...holder, args: [] } : null;
            valueCalls.set(site.start, found);
            if (found) results.valueCalls.push(found);
        }
        return found ?? undefined;
    };
    // `xs.push({ body: x })`: x is at `.body` of the element.
    const keyedBy = (key: string | undefined, feeds: Feed[]) => key === undefined ? feeds
        : feeds.map((f) => ({ ...f, intoPath: `${f.intoPath ?? f.into}.${key}` }));
    for (const call of state.pendingCalls) {
        const name = call.site.name;
        // `state.calls.push(x)` with `state` imported: push is always the
        // array's, so it stores here rather than waiting for a method lookup
        // in the other file that will find none.
        if (call.storeOn && (name === "push" || name === "unshift")) {
            const stored = elementStore(call.storeOn, call.site.chain, call.site.thisClass, name);
            if (stored.length > 0) { answers.set(call.id, keyedBy(call.key, stored)); continue; }
        }
        const { callee, importReceiver, foreignReceiver, fallbackCallee } = resolveSite(call.site);
        if (foreignReceiver) {
            const entry = {
                callee: foreignReceiver.imp, member: name, receiver: foreignReceiver,
                argIndex: call.argIndex, id: call.id, fallback: [],
                ...(call.key !== undefined && { key: call.key }),
                ...(fallbackCallee && { fallbackCallee }),
            };
            results.deferredCallFeeds.push(entry);
            deferred.push({ entry, fallback: call.fallback, site: call.site });
            continue;
        }
        // Gap 25: `C.m(x)` with `C` imported. Same hand-off as an imported
        // function, keyed by the class's import and the method's name.
        if (importReceiver) {
            const entry = { callee: importReceiver, member: name, argIndex: call.argIndex, id: call.id, fallback: [], ...(call.key !== undefined && { key: call.key }) };
            results.deferredCallFeeds.push(entry);
            // `handlers.save(x)` with `handlers` an imported object, not a
            // class: no method will be found, so a slot waits in the fallback.
            const through = !call.storeTarget ? valueCallAt(call.site) : undefined;
            const slot = through ? slotFor(call.site) : undefined;
            if (through && slot) through.args.push({ argIndex: call.argIndex, ...(call.key !== undefined && { key: call.key }), slot });
            deferred.push({ entry, fallback: call.fallback, site: call.site, ...(slot && { slot, call: call.site.start }) });
            trace("resolve", `call ${importReceiver.name}.${name}(arg ${call.argIndex}) -> imported class, resolved across files later`);
            continue;
        }
        // The callee is imported — found late or not, its parameters live in
        // another file. Leave the placeholder in place and queue it for gap 16's
        // resolution in analyse.ts, with the gap 18 pass-through to use if that
        // finds no parameter. The fallback is expanded below, once every
        // placeholder in this file has an answer.
        if (callee?.kind === "import") {
            const entry = { callee, argIndex: call.argIndex, id: call.id, fallback: [], ...(call.key !== undefined && { key: call.key }) };
            results.deferredCallFeeds.push(entry);
            // The import may be no function of ours but a value holding one
            // (`export const C = wrap(fn)`): a slot waits in the fallback, as
            // for `handlers.save(x)` above, used only if no parameter is found.
            // Only an import of our own files (rewritten to a path): a
            // package's holds no code of ours.
            const ours = callee.source !== undefined && isAbsolute(callee.source);
            const through = ours && !call.storeTarget && !call.storeOn ? valueCallAt(call.site) : undefined;
            const slot = through ? slotFor(call.site) : undefined;
            if (through && slot) through.args.push({ argIndex: call.argIndex, ...(call.key !== undefined && { key: call.key }), slot });
            deferred.push({ entry, fallback: call.fallback, site: call.site, ...(slot && { slot, call: call.site.start }) });
            trace("resolve", `call ${name}(arg ${call.argIndex}) -> import, resolved across files later`);
            continue;
        }
        const params = argTargets(callee, call.argIndex, call.key);
        let stored: Feed[] = [];
        // `h.fn(x)`, `f(v)` with f a parameter: the argument waits in a slot
        // for the functions the value can be, and passes through meanwhile —
        // which is dropped once they are found.
        const through = !params && !call.storeTarget && !call.storeOn && !call.storesNothing && callee?.kind !== "function" && callee?.kind !== "class"
            ? valueCallAt(call.site)
            : undefined;
        if (through) {
            const slot = slotFor(call.site);
            through.args.push({ argIndex: call.argIndex, ...(call.key !== undefined && { key: call.key }), slot });
            answers.set(call.id, [
                { ...feedOf(slot, false), call: call.site.start },
                ...call.fallback.map((target) => ({ ...throughUnknownCall(feedOf(target, true), pieceOf(call)), fallbackOf: call.site.start })),
                ...(call.site.discarded && call.fallback.length === 0 ? underKey(call.key, [{ ...feedOf(endFor(call.site), false), fallbackOf: call.site.start }]) : []),
            ]);
            trace("resolve", `call ${name}(arg ${call.argIndex}) -> through a value, resolved once the graph is built`);
            continue;
        }
        const keyed = (feeds: Feed[]) => keyedBy(call.key, feeds);
        answers.set(call.id, params
            ? params.map((param) => landed({ ...feedOf(param, false), call: call.site.start }, argLanding(callee, call.argIndex, call.key, param)))
            : call.storeTarget
                ? keyed([{ ...feedOf(call.storeTarget, false), shape: "contained" as const, into: ELEMENT }])
                : call.storesNothing
                ? []
                : call.storeOn && (stored = elementStore(call.storeOn, call.site.chain, call.site.thisClass, call.site.name)).length > 0
                ? keyed(stored)
                : call.site.discarded && call.fallback.length === 0 && callee?.kind !== "function" && callee?.kind !== "class"
                ? underKey(call.key, [feedOf(endFor(call.site), false)])
                : call.fallback.map((target) => throughUnknownCall(feedOf(target, true), pieceOf(call))));
        trace("resolve", params
            ? `call ${name}(arg ${call.argIndex}${call.key ? `.${call.key}` : ""}) -> ${params.map((p) => p.name).join(", ") || "no parameter reads it"}`
            : `call ${name}(arg ${call.argIndex}) -> no parameter, passes through`);
    }

    // `x = …` writes to whatever `x` names once every scope is complete. If it
    // names nothing, the value goes where the enclosing expression's does.
    for (const target of state.pendingTargets) {
        const found = lookup(target.name, target.chain);
        answers.set(target.id, found
            ? [feedOf(found, false)]
            : target.fallback.map((t) => feedOf(t, target.fallbackInferred)));
    }

    // The method name in `o.m(x)` is a use of whichever method the call
    // resolved to — and of nothing at all when it didn't. Attached before the
    // rewrite below, since its feeds can hold placeholders of their own.
    for (const pending of state.pendingCallees) {
        const { callee, external, unresolved, importReceiver, foreignReceiver, fallbackCallee } = resolveSite(pending.site);
        const through = !callee && !foreignReceiver && !importReceiver ? valueCallAt(pending.site) : undefined;
        if (callee) {
            attachUse(callee, pending.use, pending.inReturnStatement, pending.fn);
            // An imported callee given arguments has a value call (above); its
            // result waits in a slot too, should the import hold a function.
            const imported = callee.kind === "import" ? valueCalls.get(pending.site.start) : undefined;
            if (imported) {
                imported.result = slotFor(pending.site);
                attachUse(imported.result, { ...pending.use }, pending.inReturnStatement, pending.fn);
            }
            results.lookups.resolved++;
        } else if (through) {
            // What the call gives back waits in a slot of its own.
            through.result = slotFor(pending.site);
            attachUse(through.result, pending.use, pending.inReturnStatement, pending.fn);
            results.lookups.resolved++;
        } else if (foreignReceiver) {
            results.deferredMethodUses.push({
                receiver: foreignReceiver.imp, receiverRef: foreignReceiver, member: pending.site.name,
                use: pending.use, inReturnStatement: pending.inReturnStatement, fn: pending.fn,
                ...(fallbackCallee && { fallbackCallee }),
            });
            results.lookups.resolved++;
        } else if (importReceiver) {
            // The result of a call through an imported object (see above).
            const through = valueCallAt(pending.site);
            if (through) {
                through.result = slotFor(pending.site);
                attachUse(through.result, { ...pending.use }, pending.inReturnStatement, pending.fn);
            }
            // Gap 25: attached in analyse.ts once the import finds the class.
            results.deferredMethodUses.push({
                receiver: importReceiver, member: pending.site.name, use: pending.use,
                inReturnStatement: pending.inReturnStatement, fn: pending.fn,
            });
            results.lookups.resolved++;
        } else if (!unresolved && (external || KNOWN_GLOBALS.has(pending.site.name))) {
            results.lookups.external++;
        } else {
            results.lookups.unresolved++;
        }
    }

    /** A slot node, at an offset no source can have. */
    function slotFor(site: Parameters<typeof valueCalleeOf>[0]): Binding {
        const slot: Binding = {
            name: `${site.name}()`, kind: "slot", varType: "N/A", file: state.currentFile,
            start: SLOT_BASE + (++state.slotCount), line: site.line ?? 0, role: "declaration", uses: [], call: site.start,
        };
        results.declarations.push(slot);
        return slot;
    }

    /**
     * Where a value ends when it goes into a call we can't see into and
     * nothing takes the call's result (CallSite.discarded): `this.logger.warn(url)`,
     * `mailer.send({ to })`. Without it the value would vanish from the trace
     * at exactly the line that matters — where it leaves the code we can read.
     * No call is special-cased by name; any such call is an end.
     */
    function endFor(site: CallSite): Binding {
        let end = ends.get(site);
        if (!end) {
            end = {
                name: `${calleeText(site)}()`, kind: "call", varType: "N/A", file: state.currentFile,
                start: SLOT_BASE + (++state.slotCount), line: site.line ?? 0, role: "declaration", uses: [], call: site.start,
            };
            results.declarations.push(end);
            ends.set(site, end);
        }
        return end;
    }

    const expand = (fed: Feed): Feed[] => {
        const answer = fed.file === state.currentFile ? answers.get(fed.start) : undefined;
        if (!answer) return [fed];          // a real target, or gap 16's to resolve
        // The answer says where the value lands; the placeholder knew what it was.
        const expanded = answer.flatMap(expand).map((e) => carryLanding(withShape(e, fed.shape), fed));
        // Inferred, or a piece, anywhere on the way: so is what it expands to.
        return fed.inferred || fed.piece
            ? expanded.map((e) => ({ ...e, ...(fed.inferred && { inferred: true }), ...(fed.piece && { piece: true as const }) }))
            : expanded;
    };

    for (const { entry, fallback, slot, call, site } of deferred) {
        entry.fallback = site.discarded && fallback.length === 0
            ? underKey(entry.key, [feedOf(endFor(site), false)])
            : fallback.map((target) => throughUnknownCall(feedOf(target, true), pieceOf({ site, key: entry.key }))).flatMap(expand);
        if (slot && call !== undefined) {
            entry.fallback = [{ ...feedOf(slot, false), call }, ...entry.fallback.map((fed) => ({ ...fed, fallbackOf: call }))];
        }
    }
    for (const write of state.pendingForeignWrites) {
        results.deferredMemberWrites.push({
            receiver: write.receiver, file: state.currentFile, id: write.id,
            around: write.fallback.map((target) => feedOf(target, write.fallbackInferred)).flatMap(expand),
            ...(write.member !== undefined && { member: write.member }),
            ...(write.plain && { plain: write.plain }),
        });
    }

    // Gap 25's deferred method uses belong to no declaration in this file yet,
    // but their feeds can hold this file's placeholders (`f(C.m(x))`) too.
    const uses = [
        ...results.declarations.flatMap((declaration) => declaration.uses),
        ...[...results.globals.values()].flatMap((global) => global.uses),
        ...results.deferredMethodUses.map((deferredUse) => deferredUse.use),
        ...results.deferredMemberReads.map((deferredRead) => deferredRead.use),
    ];
    for (const use of uses) {
        if (!use.feeds?.some((fed) => fed.start < 0)) continue;
        // One entry per target. Two routes to the same target are one feed,
        // and it is proven if either route was.
        const byTarget = new Map<string, Feed>();
        for (const fed of use.feeds.flatMap(expand)) {
            const key = `${fed.file}:${fed.start}`;
            const seen = byTarget.get(key);
            if (!seen) byTarget.set(key, fed);
            else if (seen.inferred && !fed.inferred) byTarget.set(key, fed);
        }
        if (byTarget.size > 0) use.feeds = [...byTarget.values()];
        else delete use.feeds;      // fell back to nothing: no target, as before
    }
}
