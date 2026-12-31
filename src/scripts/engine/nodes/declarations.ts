/**
 * Declarations: identifiers (declared or used), variables, and object properties.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Results, Scope } from "../../types";
import { functionTypeIn, newedClassOf, typeNameOf } from "../classes";
import { slotOf } from "../params";
import { chainOf } from "../scope";
import { ELEMENT, itemFeeds, stampedFeeds, markReturn } from "../shapes";
import { state } from "../state";
import { trace } from "../trace-hook";
import { makeUse } from "../uses";
import { collectPatternNames, walkVariables } from "../walk";

export function visitIdentifier(node: TSESTree.Identifier, results: Results, stack: Scope[]): void {
    // create a use of the node
    const use = makeUse(node);
    markReturn(use);
    // populate feeds from currentFeedTargets
    if (state.currentFeedTargets.length > 0) {
        // Inferred is set only when true, so a proven feed stays exactly the
        // shape it has always been and graph.json doesn't grow a false on
        // every use.
        use.feeds = stampedFeeds(state.currentFeedTargets);
    }
    const items = itemFeeds();
    if (items.length > 0) use.feeds = [...(use.feeds ?? []), ...items];
    if (state.currentCallee?.identifier === node) use.call = state.currentCallee.call;
    // 
    // Looks up the declaration of this identifier name in the scope stack,
    // returning the nearest matching declared variable/function/param, or undefined if not found
    const feedNote = use.feeds ? ` (feeds ${use.feeds.map(f => f.name).join(" + ")})` : "";

    // Never resolved here (gap 8). A declaration further down an inner
    // scope can still shadow the outer one this would find now, so every
    // use waits until the walk is over and every scope is complete.
    trace("defer", `${node.name} at offset ${node.range[0]}${feedNote}`);
    state.pendingUses.push({ use, chain: chainOf(stack), inReturnStatement: state.inReturnStatement, fn: state.currentFunction });
}

// var/let/const (also for-of / for-in / classic for loop vars).
// node.kind is the "var" | "let" | "const" keyword — record it as varType.
// The id can be a destructuring pattern, so go through collectPatternNames;
// the init is where uses live, so harvest those as "use" bindings.
// Each declarator is handled here rather than in a separate
// `VariableDeclarator` branch, because a declarator on its own can't see
// `node.kind` (the var/let/const keyword) and — more importantly — can't
// tell which bindings are *its own*. Slicing the scope's declarations
// around each collectPatternNames call pairs a declarator with exactly
// the names it introduced, which is what the feed target has to be.
//
// The old code took "the last declaration in scope" as the target. That
// was wrong twice over: `const { a, b } = foo()` fed only `b`, and
// `const a = foo(), b = 2` fed `b` — a variable foo has nothing to do
// with — because every declarator's names were pushed up front.
export function visitVariableDeclaration(node: TSESTree.VariableDeclaration, results: Results, stack: Scope[]): void {
    for (const decl of node.declarations) {
        // grabs the top (latest) list. 
        const scopeDeclarations = stack[stack.length - 1]!.declarations;
        const before = scopeDeclarations.length;

        // Prevent the classification of all "id" fields as variables
        const initType = decl.init?.type;
        const isFunction = initType === "ArrowFunctionExpression" || initType === "FunctionExpression";
        // sends it over to collectPatternNames with the top list
        // (it first checks if the type is a function expression (see above) to send the correct "kind")
        collectPatternNames(decl.id, scopeDeclarations, isFunction ? "function" : "variable", node.kind);

        // Everything pushed by this declarator — one name normally, several
        // for a destructuring pattern, none for `let x` with no init.
        const targets = scopeDeclarations.slice(before);
        // `const c = new C()` holds a C (gap 20), unless annotated otherwise.
        // `const h: H = (c) => …` — the function is an H.
        if (decl.init && (decl.init.type === "ArrowFunctionExpression" || decl.init.type === "FunctionExpression")) {
            const declared = decl.id.type === "Identifier" ? functionTypeIn(decl.id.typeAnnotation) : undefined;
            if (declared) state.functionTypeOf.set(decl.init, declared);
        }
        // `const { a, b: c } = o` — which property each name takes.
        const previousKeys = state.declaratorKeys;
        state.declaratorKeys = new Map();
        if (decl.id.type === "ObjectPattern") {
            const slot = slotOf(decl.id, targets);
            for (const [key, names] of Object.entries(slot.keys ?? {})) {
                for (const name of names) state.declaratorKeys.set(name.start, key);
            }
        }
        // `const [a, b] = xs`: each name takes an element.
        if (decl.id.type === "ArrayPattern") {
            let spread = false;
            decl.id.elements.forEach((element, index) => {
                if (element?.type === "RestElement") spread = true;
                const id = element?.type === "AssignmentPattern" ? element.left : element;
                // `const [a, b] = xs`: a takes position 0; `...rest` takes whatever is left.
                if (id?.type === "Identifier") state.declaratorKeys.set(id.range[0], spread ? ELEMENT : String(index));
            });
        }
        const newed = newedClassOf(decl.init);
        if (newed && targets.length === 1 && !targets[0]!.typeName) targets[0]!.typeName = newed;

        const previous = state.currentFeedTargets;   // save
        const previousInferred = state.currentFeedsInferred;
        state.currentFeedTargets = targets;          // set
        state.currentFeedsInferred = false;          // a declarator names its target outright
        if (targets.length) trace("feed", `anything used from here flows into ${targets.map(t => t.name).join(" + ")}`, 1);

        if (decl.init) {                       // only if there's an init to walk
            walkVariables(decl.init, results, stack); // walk — uses inside get stamped
        }

        state.declaratorKeys = previousKeys;
        if (targets.length) trace("feed", `done — ${targets.map(t => t.name).join(" + ")} no longer the target`, -1);
        state.currentFeedTargets = previous;         // restore
        state.currentFeedsInferred = previousInferred;
    }
}

// { a: b } — an object literal property. A non-computed key is a label,
// not a reference: the `a` names the property, so walking it would resolve
// to any variable that happens to also be called `a` and record a use that
// isn't in the source. Shorthand { z } is the same problem twice over —
// key and value are separate nodes at the same offset, so `z` got two
// identical uses. Only a computed key, { [k]: v }, really does read a
// variable. Same computed/non-computed split as MethodDefinition's key
// and a MemberExpression's property.
export function visitProperty(node: TSESTree.Property, results: Results, stack: Scope[]): void {
    if (node.computed) walkVariables(node.key, results, stack);
    walkVariables(node.value, results, stack);
}
