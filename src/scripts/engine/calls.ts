/**
 * Calls connected once the whole file has been walked, when every function,
 * method and field it could reach is known.
 */
import { KNOWN_GLOBALS } from "../globals";
import type { Binding, Results } from "../types";
import { resolveSite } from "./classes";
import { argLanding, argTargets } from "./params";
import { lookup } from "./scope";
import { carryLanding, landed, throughUnknownCall, withShape } from "./shapes";
import { type Feed, state } from "./state";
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
export function resolvePendingCalls(results: Results, fieldAnswers: Map<number, Feed[]>): void {
    if (
        state.pendingCalls.length === 0 && state.pendingCallees.length === 0 && state.pendingTargets.length === 0 &&
        fieldAnswers.size === 0 && state.pendingForeignWrites.length === 0 && results.deferredMemberReads.length === 0
    ) return;

    // Field writes (gap 20) are answered already; their placeholders are
    // rewritten by the same pass as everything else.
    const answers = new Map<number, Feed[]>(fieldAnswers);
    const deferred: { entry: Results["deferredCallFeeds"][number]; fallback: Binding[] }[] = [];
    for (const call of state.pendingCalls) {
        const { callee, importReceiver, foreignReceiver, fallbackCallee } = resolveSite(call.site);
        const name = call.site.name;
        if (foreignReceiver) {
            const entry = {
                callee: foreignReceiver.imp, member: name, receiver: foreignReceiver,
                argIndex: call.argIndex, id: call.id, fallback: [],
                ...(call.key !== undefined && { key: call.key }),
                ...(fallbackCallee && { fallbackCallee }),
            };
            results.deferredCallFeeds.push(entry);
            deferred.push({ entry, fallback: call.fallback });
            continue;
        }
        // Gap 25: `C.m(x)` with `C` imported. Same hand-off as an imported
        // function, keyed by the class's import and the method's name.
        if (importReceiver) {
            const entry = { callee: importReceiver, member: name, argIndex: call.argIndex, id: call.id, fallback: [], ...(call.key !== undefined && { key: call.key }) };
            results.deferredCallFeeds.push(entry);
            deferred.push({ entry, fallback: call.fallback });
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
            deferred.push({ entry, fallback: call.fallback });
            trace("resolve", `call ${name}(arg ${call.argIndex}) -> import, resolved across files later`);
            continue;
        }
        const params = argTargets(callee, call.argIndex, call.key);
        answers.set(call.id, params
            ? params.map((param) => landed({ ...feedOf(param, false), call: call.site.start }, argLanding(callee, call.argIndex, call.key, param)))
            : call.storeTarget
                ? [feedOf(call.storeTarget, false)]
                : call.fallback.map((target) => throughUnknownCall(feedOf(target, true))));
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
        if (callee) {
            attachUse(callee, pending.use, pending.inReturnStatement, pending.fn);
            results.lookups.resolved++;
        } else if (foreignReceiver) {
            results.deferredMethodUses.push({
                receiver: foreignReceiver.imp, receiverRef: foreignReceiver, member: pending.site.name,
                use: pending.use, inReturnStatement: pending.inReturnStatement, fn: pending.fn,
                ...(fallbackCallee && { fallbackCallee }),
            });
            results.lookups.resolved++;
        } else if (importReceiver) {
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

    const expand = (fed: Feed): Feed[] => {
        const answer = fed.file === state.currentFile ? answers.get(fed.start) : undefined;
        if (!answer) return [fed];          // a real target, or gap 16's to resolve
        // The answer says where the value lands; the placeholder knew what it was.
        const expanded = answer.flatMap(expand).map((e) => carryLanding(withShape(e, fed.shape), fed));
        return fed.inferred ? expanded.map((e) => ({ ...e, inferred: true })) : expanded;
    };

    for (const { entry, fallback } of deferred) {
        entry.fallback = fallback.map((target) => throughUnknownCall(feedOf(target, true))).flatMap(expand);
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
