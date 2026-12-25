/**
 * Assignments (`a = b`, `this.x = v`, `o.p = v`) and member reads (`o.p`).
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Binding, Results, Scope } from "../../types";
import { fieldNameOf, noteFieldName, thisFieldOf, throughWriteTarget } from "../classes";
import { chainOf, placeholder } from "../scope";
import { itemFeeds, stampedFeeds, returnKeyHere } from "../shapes";
import { state } from "../state";
import { makeUse } from "../uses";
import { walkVariables } from "../walk";

/*
    Reassignment — gap 5. Note what was actually missing: in `let x; x = foo()`
    both identifiers already resolved, `x` to its declaration and `foo` to its
    function. What no one recorded is that foo's value lands in x, because only
    a declaration's initializer ever set a feed target. So this is not a
    resolution problem, it's a missing `feeds` stamp — the fix belongs here and
    not anywhere near `lookup`.

    The branch does for `x = foo()` what the VariableDeclaration branch does for
    `const x = foo()`: point currentFeedTargets at the thing being written, walk
    the right-hand side so the uses inside get stamped, then restore.

    Two details that look arbitrary and aren't:

    - `left` is walked BEFORE the target is set. Walking it after would stamp the
      write as flowing into itself, so `x = 1` would emit `x -> x`.
    - When the left side can't be named — `o.p = foo()`, or an identifier that
      resolves to nothing — the target falls back to `previous` rather than [].
      Not naming the write target says nothing about where the expression's own
      value goes, and `const a = (o.p = foo())` really does put foo's result in
      `a`. [] would throw that away.
*/
export function visitAssignment(node: TSESTree.AssignmentExpression, results: Results, stack: Scope[]): void {
    walkVariables(node.left, results, stack);
    const previous : Binding[] = state.currentFeedTargets;
    const previousInferred = state.currentFeedsInferred;

    if (node.left.type === "Identifier") {
        // Resolved after the walk, like every other name (gap 8). If it
        // names a declaration the flow is proven; if not, it falls back to
        // `previous` with whatever qualification those targets already had.
        const target = placeholder(node.left.name);
        target.kind = "variable";
        state.pendingTargets.push({
            name: node.left.name, chain: chainOf(stack), id: target.start,
            fallback: previous, fallbackInferred: previousInferred,
        });
        state.currentFeedTargets = [target];
        state.currentFeedsInferred = false;
    } else if (
        node.left.type === "MemberExpression" && node.left.object.type === "ThisExpression" &&
        !node.left.computed && state.thisClass !== null
    ) {
        // Gap 20: `this.x = y` writes the field, proven. Which class's
        // field waits for the walk to finish; see `resolveFields`.
        const name = fieldNameOf(node.left.property);
        if (name !== undefined) {
            const target = placeholder(name);
            target.kind = "field";
            state.fieldWrites.push({ cls: state.thisClass, name, property: node.left.property, id: target.start });
            noteFieldName(state.thisClass, name);
            state.currentFeedTargets = [target];
            state.currentFeedsInferred = false;
        }
    } else if (node.left.type === "MemberExpression") {
        // `this.x[k] = v`, `this.x.p = v`, `(this.x ??= {})[k] = v`: a write
        // through the field changes what it holds.
        const name = thisFieldOf(node.left.object);
        if (name !== undefined) {
            state.currentFeedTargets = [throughWriteTarget(name, previous, previousInferred, true)];
            state.currentFeedsInferred = false;
        } else {
            // `o.x = v` with `o` some other receiver: which field, if any,
            // waits for `o`'s class (resolveFields).
            const target = placeholder(fieldNameOf(node.left.property) ?? "member");
            target.kind = "field";
            state.memberWrites.push({
                left: node.left, chain: chainOf(stack), thisClass: state.thisClass, id: target.start,
                fallback: previous, fallbackInferred: previousInferred,
            });
            state.currentFeedTargets = [target];
            state.currentFeedsInferred = false;
        }
    }
    walkVariables(node.right, results, stack);
    // Restore currentFeedTargets to its previous value after handling AssignmentExpression
    state.currentFeedTargets = previous;
    state.currentFeedsInferred = previousInferred;
}

export function visitMember(node: TSESTree.MemberExpression, results: Results, stack: Scope[]): void {
    // Gap 20: `this.x` reads the field, and carries it wherever the
    // expression around it goes — the same stamp an identifier gets.
    const name = node.object.type === "ThisExpression" && !node.computed && state.thisClass !== null
        ? fieldNameOf(node.property)
        : undefined;
    if (name !== undefined) {
        const use = makeUse(node.property);
        const returnInto = returnKeyHere();
        if (returnInto !== undefined) use.returnInto = returnInto;
        use.name = name;
        if (state.currentFeedTargets.length > 0) {
            use.feeds = stampedFeeds(state.currentFeedTargets);
        }
        const items = itemFeeds();
        if (items.length > 0) use.feeds = [...(use.feeds ?? []), ...items];
        state.fieldReads.push({ cls: state.thisClass!, use, inReturnStatement: state.inReturnStatement, fn: state.currentFunction });
        return;
    }
    // `o.x` with any other receiver: `o`'s field, once its class is known.
    // `o` itself is still read below, as it always was.
    const memberName = node.computed ? undefined : fieldNameOf(node.property);
    if (memberName !== undefined) {
        const use = makeUse(node.property);
        const returnInto = returnKeyHere();
        if (returnInto !== undefined) use.returnInto = returnInto;
        use.name = memberName;
        if (state.currentFeedTargets.length > 0) {
            use.feeds = stampedFeeds(state.currentFeedTargets);
        }
        const items = itemFeeds();
        if (items.length > 0) use.feeds = [...(use.feeds ?? []), ...items];
        state.memberReads.push({
            object: node.object, name: memberName, use, chain: chainOf(stack), thisClass: state.thisClass,
            inReturnStatement: state.inReturnStatement, fn: state.currentFunction,
        });
    }
    walkVariables(node.object, results, stack);
    if (node.computed) walkVariables(node.property, results, stack);
}
