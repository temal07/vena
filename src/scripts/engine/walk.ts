/**
 * The AST walk itself: walkNode visits every node of a file and records
 * declarations, uses and feeds.
 */
import type { Binding, Kind, ParamSlot, ReExport, Results, Scope } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { declareField, fieldNameOf, newedClassOf, noteFieldName, receiverOf, STORING_METHODS, thisFieldOf, throughWriteTarget, typeNameOf } from "./classes";
import { slotOf } from "./params";
import { chainOf, makeBinding, opensScope, placeholder, popScope, pushScope } from "./scope";
import { stampedFeed } from "./shapes";
import { type CallSite, state } from "./state";
import { trace } from "./trace-hook";
import { feedOf, makeUse } from "./uses";


export function walkVariables(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    if (node === null || node === undefined || typeof node !== "object" || Array.isArray(node)) {
        walkNode(node, results, stack);
        return;
    }
    state.ancestors.push(node);
    try {
        walkNode(node, results, stack);
    } finally {
        state.ancestors.pop();
    }
}

function walkNode(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    // 1. null / undefined — skip
    if (node === null || node === undefined) {
        return;
    }

    // 2. primitives — nothing to descend into
    if (typeof node !== "object") {
        return;
    }

    // 3. arrays — recurse element-wise
    if (Array.isArray(node)) {
        for (const item of node) {
            walkVariables(item, results, stack);
        }
        return;
    }


    if (node.type === "Identifier") {
        // create a use of the node
        const use = makeUse(node);
        // populate feeds from currentFeedTargets
        if (state.currentFeedTargets.length > 0) {
            // Inferred is set only when true, so a proven feed stays exactly the
            // shape it has always been and graph.json doesn't grow a false on
            // every use.
            use.feeds = state.currentFeedTargets.map(t => stampedFeed(t));
        }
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

    // import { parse } from "acorn" — each specifier binds a local name
    if (node.type === "ImportDeclaration") {
        for (const spec of node.specifiers) {
            const binding = makeBinding(spec.local, "declaration", "import");
            binding.source = state.currentResolveSpecifier(node.source.value, binding.file);

            // What the *source* module calls this thing, which is only the same
            // as the local name when nothing was renamed. `import { a as b }`
            // binds `b` here but has to be asked for as `a` over there, and
            // matching on the local name meant every renaming import silently
            // failed to link. A default import binds whatever name the importer
            // chose and has to be asked for as `default`; a namespace import
            // binds the whole module object, so there is no one name to ask for.
            binding.imported =
                spec.type === "ImportDefaultSpecifier" ? "default" :
                spec.type === "ImportNamespaceSpecifier" ? "*" :
                (spec.imported as TSESTree.Identifier | undefined)?.name ?? binding.name;

            // `import type { X }` and `import { type X }` — both spellings.
            if (node.importKind === "type" || (spec as any).importKind === "type") {
                binding.typeOnly = true;
            }

            stack[stack.length - 1]!.declarations.push(binding);
        }
    }

    // export ... from — a name published here that is declared somewhere else.
    // Handled before the generic recursion because these statements have no
    // `declaration` to descend into: the names live in `specifiers` beside a
    // `source`, so the ordinary walk records nothing at all and a barrel file
    // contributes zero declarations to the graph. That is gap 21, and it is why
    // the linker's search for a declaration *inside* the barrel could never
    // succeed — the language guarantees there is nothing there to find.
    //
    // The `node.source` guard matters. `export const alpha = 1` and
    // `export { beta }` are the same node type without a source, and both
    // already work: the first because the generic walk descends into
    // `declaration` and the VariableDeclaration branch records `alpha`, the
    // second because `beta` was recorded by its own `const`. Those must keep
    // falling through to the bottom of this function.
    if (node.type === "ExportNamedDeclaration" && node.source) {
        const source = state.currentResolveSpecifier(node.source.value, state.currentFile);
        for (const spec of node.specifiers) {
            const local = (spec.local as TSESTree.Identifier | undefined)?.name;
            const exported = (spec.exported as TSESTree.Identifier | undefined)?.name;
            if (!local || !exported) continue;
            const entry: ReExport = { exported, local, source };
            if (node.exportKind === "type" || (spec as any).exportKind === "type") {
                entry.typeOnly = true;
            }
            results.reExports.push(entry);
            trace("reexport", `${exported} <- ${local} from ${node.source.value}`);
        }
        // Nothing in here is a use. `local` names something in the *other*
        // file, so letting the generic walk try to resolve it against this
        // file's scopes charged a genuine miss to the unresolved counter for a
        // name that was never going to be in scope.
        return;
    }

    // Everything this file publishes from its own declarations. Recorded, but
    // deliberately *not* returned from: `export const alpha = 1` still has to
    // fall through so the VariableDeclaration branch below declares `alpha` the
    // way it always has. This table only says which names are public, which is
    // a different question from which names exist — and the right one to ask
    // when another module comes looking for one of them.
    if (node.type === "ExportNamedDeclaration" && !node.source) {
        // export { beta }, export { beta as b } — exported name -> local name.
        for (const spec of node.specifiers) {
            const local = (spec.local as TSESTree.Identifier | undefined)?.name;
            const exported = (spec.exported as TSESTree.Identifier | undefined)?.name;
            if (local && exported) results.exports.set(exported, local);
        }
        // export const/function/class/type X — published under its own name.
        for (const name of exportedDeclarationNames(node.declaration)) {
            results.exports.set(name, name);
        }
    }

    // export default — recorded only when it has a name to record. An anonymous
    // `export default () => {}` declares nothing the rest of the project can
    // address, so there is deliberately no entry: an importer of it links to
    // nothing, which is the honest outcome rather than a guessed one.
    // `export default new Environment()` — Outline's env. The instance gets a
    // node of its own, named `default`, holding the class (gap 20), so that
    // `import env from` links to something whose class is known.
    if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "NewExpression") {
        const instance = makeBinding({ name: "default", loc: node.declaration.loc, range: node.declaration.range }, "declaration", "variable", "const");
        const typeName = newedClassOf(node.declaration);
        if (typeName) instance.typeName = typeName;
        stack[0]!.declarations.push(instance);
        results.exports.set("default", "default");
        const previous = state.currentFeedTargets;
        const previousInferred = state.currentFeedsInferred;
        state.currentFeedTargets = [instance];
        state.currentFeedsInferred = false;
        walkVariables(node.declaration, results, stack);
        state.currentFeedTargets = previous;
        state.currentFeedsInferred = previousInferred;
        return;
    }

    if (node.type === "ExportDefaultDeclaration") {
        const declaration = node.declaration as any;
        const name =
            declaration?.type === "Identifier" ? declaration.name :
            declaration?.id?.name ?? undefined;
        if (name) results.exports.set("default", name);
    }

    // export * from "./other" — and export * as ns from "./other"
    if (node.type === "ExportAllDeclaration") {
        const source = state.currentResolveSpecifier(node.source.value, state.currentFile);
        const entry: ReExport = { source, star: true };
        // `export * as ns from` republishes the module as a single namespace
        // instead of spilling its names into this one, so it is not a wildcard
        // to search: recorded, but deliberately not followed by name later.
        if (node.exported) entry.namespace = (node.exported as TSESTree.Identifier).name;
        if (node.exportKind === "type") entry.typeOnly = true;
        results.reExports.push(entry);
        trace("reexport", `* ${entry.namespace ? `as ${entry.namespace} ` : ""}from ${node.source.value}`);
        return;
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
    if (node.type === "VariableDeclaration") {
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
                const declared = decl.id.type === "Identifier" ? typeNameOf(decl.id.typeAnnotation) : undefined;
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
        return;   // declarators are walked above; don't let the generic loop repeat them
    }

    // Loops: walk the children in *source* order rather than the parser's.
    //
    // The generic recursion at the bottom of this function iterates
    // `Object.values(node)`, and typescript-estree emits a node's properties
    // alphabetically — so `body` comes before `init`, `left`, `test` and
    // `update`. The walker was therefore visiting a loop's body before the
    // loop's own variable had been declared, and
    // `for (let i = 0; i < 3; i++) { const b = i; }` dropped the use of `i`
    // inside the body while still resolving the two in `i < 3` and `i++`
    // (those are walked after `init`, so by then it exists). Naming the
    // children explicitly is the same move VariableDeclaration and
    // MethodDefinition already make to control their own traversal.
    //
    // Note this is *not* the hoisting gap: nothing here is used before it is
    // declared in the source, only before the walker happened to reach it.
    if (node.type === "ForStatement") {
        const scoped = opensScope(node.init);
        if (scoped) pushScope("for", stack);
        if (node.init) walkVariables(node.init, results, stack);
        if (node.test) walkVariables(node.test, results, stack);
        if (node.update) walkVariables(node.update, results, stack);
        walkVariables(node.body, results, stack);
        if (scoped) popScope(results, stack);
        return;
    }

    // for (const x of xs) / for (const k in o) — `left` declares the loop
    // variable and `right` is the iterable being read; both have to be walked
    // before the body that uses them. `right` goes first, outside the loop's
    // scope: in `for (const path of paths)` it is read before `path` exists.
    if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
        const scoped = opensScope(node.left);
        // `for (const x of xs)`: each x is an element of xs, so xs feeds x.
        // The names are made before `right` is walked, so it can feed them,
        // and only put in scope after — `right` is read outside the loop.
        const loopVars: Binding[] = [];
        if (node.type === "ForOfStatement" && scoped && node.left.type === "VariableDeclaration") {
            for (const decl of node.left.declarations) collectPatternNames(decl.id, loopVars, "variable", node.left.kind);
        }
        if (loopVars.length > 0) {
            const previous = state.currentFeedTargets;
            const previousInferred = state.currentFeedsInferred;
            state.currentFeedTargets = loopVars;
            state.currentFeedsInferred = false;
            walkVariables(node.right, results, stack);
            state.currentFeedTargets = previous;
            state.currentFeedsInferred = previousInferred;
            pushScope("for", stack);
            stack[stack.length - 1]!.declarations.push(...loopVars);
        } else {
            walkVariables(node.right, results, stack);
            if (scoped) pushScope("for", stack);
            walkVariables(node.left, results, stack);
        }
        walkVariables(node.body, results, stack);
        if (scoped) popScope(results, stack);
        return;
    }

    // switch (k) { case 1: const x = … } — the cases share one block of their
    // own. Without a scope the `const` landed in the enclosing one and, once
    // uses resolve against finished scopes, captured an outer `x` read before
    // the switch. The discriminant is read outside it, like a for-of's `right`.
    // A class's `static { }` block is the same story: a block that is not a
    // BlockStatement.
    if (node.type === "SwitchStatement") {
        walkVariables(node.discriminant, results, stack);
        pushScope("switch", stack);
        for (const switchCase of node.cases) walkVariables(switchCase, results, stack);
        popScope(results, stack);
        return;
    }
    if (node.type === "StaticBlock") {
        pushScope("static", stack);
        for (const statement of node.body) walkVariables(statement, results, stack);
        popScope(results, stack);
        return;
    }

    // { a: b } — an object literal property. A non-computed key is a label,
    // not a reference: the `a` names the property, so walking it would resolve
    // to any variable that happens to also be called `a` and record a use that
    // isn't in the source. Shorthand { z } is the same problem twice over —
    // key and value are separate nodes at the same offset, so `z` got two
    // identical uses. Only a computed key, { [k]: v }, really does read a
    // variable. Same computed/non-computed split as MethodDefinition's key
    // and a MemberExpression's property.
    if (node.type === "Property") {
        if (node.computed) walkVariables(node.key, results, stack);
        walkVariables(node.value, results, stack);
        return;
    }

    if (node.type === "ReturnStatement") {
        const previous = state.inReturnStatement;
        state.inReturnStatement = true;
        // node.argument contains the expression (x + y, {a, b}, c, etc.)
        // that is returned

        // Since there can also be empty returns: add a conditional that
        // triggers walkVariables only if node.argument exists
        // If it is an empty return statement, we don't need to walk it. 

        // `(): H => { return (c) => … }` — what's returned is an H.
        if (node.argument && (node.argument.type === "ArrowFunctionExpression" || node.argument.type === "FunctionExpression")) {
            const fnScope = [...stack].reverse().find((scope) => scope.fnReturnType !== undefined);
            if (fnScope?.fnReturnType) state.functionTypeOf.set(node.argument, fnScope.fnReturnType);
        }
        if (node.argument)
            walkVariables(node.argument, results, stack);

        state.inReturnStatement = previous;
        return;
    }

    // Functions: declaration, expression, arrow.
    // The function's own name plus every param (params can be defaults,
    // rest, or destructuring patterns).
    if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
    ) {
        // store the binding in a variable to later attach it to the param field 
        // of the Binding type.
        let funcBinding;

        // if the function has an ID (meaning it isn't an anonymous function)
        // write the function in the current stack (not a separate one) — unless
        // it is a function *expression*, whose name is visible only inside its
        // own body. In the enclosing scope `function process() {}` would capture
        // every use of the global `process` there, before it as well as after.
        let ownName: Binding | undefined;
        if (node.id) {
            trace("declare", `${node.id.name} (function) at offset ${node.id.range[0]}`);
            funcBinding = makeBinding(node.id, "declaration", "function", "N/A");
            if (node.type === "FunctionExpression") ownName = funcBinding;
            else stack[stack.length - 1]!.declarations.push(funcBinding);
        } else {
            // If there is no node.id (anonymous function), check whether a feed
            // target is available and treat it as the function binding to which
            // to attach params later. Only a lone target can name a function —
            // `const { a, b } = () => {}` has two, and neither is the function.
            if (state.currentFeedTargets.length === 1 && state.currentFeedTargets[0]!.kind === "function") {
                funcBinding = state.currentFeedTargets[0];
            }
        }
    
        // Build a parameter list with type Binding, THIS is the list that
        // needs to be separate from the stack list. 
        // Fill in the param list 
        const paramDeclarations: Binding[] = [];
        const slots: ParamSlot[] = [];
        for (const param of node.params) {
            const before = paramDeclarations.length;
            collectPatternNames(param, paramDeclarations, "param", "N/A");
            slots.push(slotOf(param, paramDeclarations.slice(before)));
        }
        // `...rest` takes every argument from its position on (gap 25).
        const restNode = node.params[node.params.length - 1];
        if (restNode?.type === "RestElement" && restNode.argument.type === "Identifier") {
            const restStart = restNode.argument.range[0];
            const restParam = paramDeclarations.find((p) => p.start === restStart);
            if (restParam) restParam.rest = true;
        }
        
        // constructor(private x) — gap 20. The parameter is an ordinary one,
        // and also declares field `x` and feeds it. The field's node is the
        // whole parameter property, so it can't share the parameter's id.
        const cls = state.nextFunctionIsMethod ? state.classStack[state.classStack.length - 1] : undefined;
        for (const param of node.params) {
            if (param.type !== "TSParameterProperty" || cls === undefined) continue;
            const id = param.parameter.type === "AssignmentPattern" ? param.parameter.left : param.parameter;
            if (id.type !== "Identifier") continue;
            const field = declareField(cls, id.name, param, results);
            const typeName = typeNameOf(id.typeAnnotation);
            if (typeName) field.typeName = typeName;
            const declared = paramDeclarations.find((p) => p.start === id.range[0]);
            declared?.uses.push({ ...makeUse(id), feeds: [feedOf(field, false)] });
        }
        // Declared as a function type: each plain parameter without an
        // annotation of its own takes that type's parameter at its position.
        const declaredAs = state.functionTypeOf.get(node);
        if (declaredAs) {
            slots.forEach((slot, index) => {
                const only = slot.names.length === 1 ? slot.names[0] : undefined;
                if (only && !only.typeName && !slot.keys && !slot.rest) only.contextType = { alias: declaredAs, index };
            });
        }
        // `(): H => async (c) => …` — an arrow's expression body is what it returns.
        const returnsType = typeNameOf(node.returnType);
        if (returnsType && (node.body?.type === "ArrowFunctionExpression" || node.body?.type === "FunctionExpression")) {
            state.functionTypeOf.set(node.body, returnsType);
        }
        // if there is a funcBinding, set it to the filled paramDeclarations list.
        if (funcBinding) {
            funcBinding.params = paramDeclarations;
            funcBinding.slots = slots;
        }
        trace("scope", `enter function ${node.id?.name ?? "(anonymous)"} — its parameters start this scope`, 1);
        // push the function now that params are filled in paramDeclarations
        stack.push({
            name: node.id?.name ?? "anonymous_func",
            // After the parameters, so `function f(f) {}` still reads the parameter.
            // A copy, so the name doesn't become one of the function's `params`.
            declarations: ownName ? [...paramDeclarations, ownName] : paramDeclarations,
            savedFeedTargets: state.currentFeedTargets,
            savedFeedsInferred: state.currentFeedsInferred,
            savedFunction: state.currentFunction,
            savedThisClass: state.thisClass,
            fnReturnType: typeNameOf(node.returnType) ?? null,
        });
        // `this`: an arrow keeps the one around it; a method's is its class;
        // any other function gets a `this` of its own, which is no class we know.
        if (node.type !== "ArrowFunctionExpression") {
            state.thisClass = state.nextFunctionIsMethod ? (state.classStack[state.classStack.length - 1] ?? null) : null;
        }
        state.nextFunctionIsMethod = false;
        // Clear the list of currentFeedTargets because we are now inside a new function scope,
        // so there are no flow-carrying targets to link variable uses to at this level.
        state.currentFeedTargets = [];
        state.currentFeedsInferred = false;
        // Set the currentFunction to the current function's binding (funcBinding),
        // or to null if there is no function binding. This keeps track of which function
        // scope we are currently in, which is important for identifying return statements
        // and properly attributing variable uses that escape through return.
        state.currentFunction = funcBinding ?? null;
    }

    // Arguments need to feed the parameters, i.e., 
    // args and params must match 

    // End result we're trying to achieve: 

    /*
        "params": [
            {
              "name": "p",
              "line": 1,
              "start": 13,
              "varType": "N/A",
              "file": "/Users/temiralimov/Desktop/flowdata/src/tests/example.ts",
              "kind": "param",
              "role": "declaration",
              "uses": [
                {
                  "name": "p",
                  "line": 1,
                  "start": 34,
                  "file": "/Users/temiralimov/Desktop/flowdata/src/tests/example.ts"
   NEW PROP ----> "feeds": {
                    "name": ARG name
                    ... rest of arg's properties
                  }       
                }
              ]
            }
          ]
    */

    if (node.type === "CallExpression" || node.type === "NewExpression") {
        let calleeName: string | undefined;
        // `super(x)` calls the superclass's constructor: the same as calling the
        // superclass by name, looked up where the `extends` was written.
        let superChain: Scope[] | undefined;
        if (node.callee.type === "Identifier") {
            // Plain call ==> the name is at node.callee.name. `new C(x)` too:
            // C's binding carries its constructor's parameters.
            calleeName = node.callee.name;
        } else if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed) {
            // Method (dotted) call ==> the name is at node.callee.property.name.
            // `this.#m()` keeps its `#`: a private `#m` and a public `m` are
            // different members, named the way fieldNameOf names fields (gap 25).
            calleeName = node.callee.property.type === "PrivateIdentifier"
                ? `#${node.callee.property.name}`
                : node.callee.property.name;
        } else if (node.callee.type === "Super") {
            const cls = state.classStack[state.classStack.length - 1];
            const parent = cls === undefined ? undefined : state.classSupers.get(cls);
            if (parent) {
                calleeName = parent.name;
                superChain = parent.chain;
            }
        } else if (node.type === "NewExpression") {
            // `new ns.C(x)`, `new (f())(x)`: no constructor to find. The
            // arguments still pass through to the new object, but that is
            // assumed, so inferred — gap 18's rule. It used to be proven.
            const previousInferred = state.currentFeedsInferred;
            if (state.currentFeedTargets.length > 0) state.currentFeedsInferred = true;
            for (const arg of node.arguments) walkVariables(arg, results, stack);
            state.currentFeedsInferred = previousInferred;
            walkVariables(node.callee, results, stack);
            return;
        }

        // `this.items.push(x)`, `this.cache.set(k, v)`: when the call resolves
        // to no method of ours, the arguments go into the field's value. A
        // field whose class has its own `add` calls that instead — so this is
        // the call's fallback, decided in resolvePendingCalls, not a shortcut.
        const storedInto = node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
            calleeName !== undefined && STORING_METHODS.has(calleeName)
            ? thisFieldOf(node.callee.object)
            : undefined;

        if (calleeName !== undefined) {
            // Resolved after the walk (resolvePendingCalls), never here: see
            // CallSite. Every argument gets a placeholder target in the meantime.
            const site: CallSite = {
                start: node.range[0],
                name: calleeName,
                chain: superChain ?? chainOf(stack),
                receiver: node.callee.type === "MemberExpression" ? receiverOf(node.callee.object) : undefined,
                thisClass: state.thisClass,
            };

            let save;
            let saveInferred;
            for (let argIndex = 0; argIndex < node.arguments.length; argIndex++) {
                save = state.currentFeedTargets;
                saveInferred = state.currentFeedsInferred;
                // Gaps 16 and 19 both started here as special cases: an imported
                // callee, and one declared later. With every callee resolved
                // after the walk, they are the general case.
                const target = placeholder(calleeName, node.range[0]);
                state.pendingCalls.push({
                    site, argIndex, id: target.start, fallback: save,
                    ...(storedInto !== undefined && { storeTarget: throughWriteTarget(storedInto, save, true, false) }),
                });

                // Gap 18: with no parameter to feed, fall through to the enclosing
                // target instead of dropping the argument. `x = y.replace(z)` used
                // to record `y -> x` (the receiver is walked below, with `save`
                // already restored) and nothing for `z` — the same call treating
                // its two halves differently for no reason but where the loop ends.
                //
                // Passing through treats an unknown call as transparent, which is
                // an over-approximation: `n = arr.push(y)` returns a length, not
                // `y`. So the stamp is marked inferred and stays separable
                // downstream, rather than being blended into proven flow.
                state.currentFeedTargets = [target];
                // A resolved parameter is proven flow, even when the enclosing
                // context was itself inferred: in `unknown(known(x))` the inner
                // `x -> param` is real regardless of the outer call. The fallback
                // carries its own inferred mark, set when it is resolved.
                state.currentFeedsInferred = false;
                const arg = node.arguments[argIndex];
                if (arg?.type === "ObjectExpression") {
                    // Gap 26: `f({ title: t, text: x })` — each property is its own
                    // argument piece, so a destructured `{ title, text }` gets `t`
                    // and `x` apart. A spread or computed key stays whole.
                    for (const prop of arg.properties) {
                        const key = prop.type === "Property" && !prop.computed
                            ? (prop.key.type === "Identifier" ? prop.key.name
                                : prop.key.type === "Literal" ? String(prop.key.value) : undefined)
                            : undefined;
                        if (key === undefined) {
                            state.currentFeedTargets = [target];
                            walkVariables(prop, results, stack);
                            continue;
                        }
                        const piece = placeholder(calleeName, node.range[0]);
                        state.pendingCalls.push({ site, argIndex, id: piece.start, fallback: save, key });
                        state.currentFeedTargets = [piece];
                        state.currentFeedsInferred = false;
                        walkVariables((prop as TSESTree.Property).value, results, stack);
                    }
                } else if (arg) {
                    walkVariables(arg, results, stack);   // guard: fewer args than params
                }
                state.currentFeedTargets = save;
                state.currentFeedsInferred = saveInferred;
            }

            // This block ensures that all sub-expressions of the function call's callee are visited.
            // For member expressions (e.g., obj.method()), both the object ('obj') and the property ('method') could reference identifiers or expressions that should be walked.
            // For other callee types (e.g., identifier, function expression), just walk the callee itself.
            if (node.callee.type === "MemberExpression") {
                // Walk the object part of the member expression (e.g., 'obj' in 'obj.method')
                walkVariables(node.callee.object, results, stack);
                // The method name is a use too, but of whatever *method* the call
                // resolves to — not of anything in scope that shares the name,
                // which is how `Bun.file()` used to record a use of a local
                // `file`. So it is built here and resolved with the call.
                const property = node.callee.property as TSESTree.Identifier;
                const use = makeUse(property);
                if (state.currentFeedTargets.length > 0) {
                    use.feeds = state.currentFeedTargets.map(t => stampedFeed(t, "result"));
                }
                use.call = node.range[0];
                state.pendingCallees.push({ site, use, inReturnStatement: state.inReturnStatement, fn: state.currentFunction });
            } else {
                // For non-member calls, walk the callee (could be identifier or another expression)
                state.currentCallee = { identifier: node.callee, call: node.range[0] };
                walkVariables(node.callee, results, stack);
            }
            state.currentCallee = null;
            return;
        }
    }

    if (node.type === "BlockStatement") {
        trace("scope", "enter block { } — names declared inside are invisible once it closes", 1);
        // Push a new stack but there is no declarations
        stack.push({
            name: "block",
            declarations: [],
            savedFeedTargets: state.currentFeedTargets,
            savedFeedsInferred: state.currentFeedsInferred,
            savedFunction: state.currentFunction,
        })
    }

    // try {} catch (err) {} — the catch param (optional since ES2019)
    // The catch param is scoped to its clause. In the enclosing block it was
    // visible before the `try` too — harmless while every use resolved as the
    // walk reached it, wrong once uses resolve against the finished block.
    if (node.type === "CatchClause") {
        pushScope("catch", stack);
        if (node.param) collectPatternNames(node.param, stack[stack.length - 1]!.declarations, "catch");
        // The names are declarations, but a destructured param can hold
        // expressions too: `catch ({ message = fallback })` reads `fallback`.
        // The names themselves resolve to their own declarations and drop out.
        if (node.param) walkVariables(node.param, results, stack);
        walkVariables(node.body, results, stack);
        popScope(results, stack);
        return;
    }

    // class R { x = init } — gap 20. The key is the field's name, not a read
    // of anything (it used to be walked as one, so `x = 1` recorded a use of
    // whatever `x` was in scope). The initialiser feeds the field. A static
    // property isn't an instance field: only its value is walked.
    if (node.type === "PropertyDefinition" || node.type === "TSAbstractPropertyDefinition") {
        if (node.computed) walkVariables(node.key, results, stack);
        const cls = state.classStack[state.classStack.length - 1];
        const name = node.computed ? undefined : fieldNameOf(node.key);

        // class R { run = (p) => p } — gap 25. A field holding a function is
        // called like a method (`this.run(x)`, `R.run(x)` when static), so it is
        // declared as one: the same binding MethodDefinition makes, with the
        // function's parameters and returns on it. As a data field the call
        // found no method of that name and its arguments passed through,
        // inferred. An arrow keeps the class's `this`; a `function` gets it as
        // a method would.
        const value = node.value;
        if (
            name !== undefined && cls !== undefined &&
            (value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression")
        ) {
            const methodBinding = makeBinding(node.key, "declaration", "function");
            methodBinding.name = name;           // `#run` keeps its `#`, as a field's does
            methodBinding.methodOf = cls;
            results.declarations.push(methodBinding);
            state.methodBindings.push({ binding: methodBinding, scope: stack[stack.length - 1]! });
            if (value.type === "FunctionExpression") state.nextFunctionIsMethod = true;
            const declared = typeNameOf(node.typeAnnotation);
            if (declared) state.functionTypeOf.set(value, declared);
            const previous = state.currentFeedTargets;
            const previousInferred = state.currentFeedsInferred;
            state.currentFeedTargets = [methodBinding];
            state.currentFeedsInferred = false;
            walkVariables(value, results, stack);
            state.currentFeedTargets = previous;
            state.currentFeedsInferred = previousInferred;
            return;
        }

        if (node.static || name === undefined || cls === undefined) {
            if (node.value) walkVariables(node.value, results, stack);
            return;
        }
        const field = declareField(cls, name, node.key, results);
        const typeName = typeNameOf(node.typeAnnotation) ?? newedClassOf(node.value);
        if (typeName) field.typeName = typeName;
        const previous = state.currentFeedTargets;
        const previousInferred = state.currentFeedsInferred;
        state.currentFeedTargets = [field];
        state.currentFeedsInferred = false;
        if (node.value) walkVariables(node.value, results, stack);
        state.currentFeedTargets = previous;
        state.currentFeedsInferred = previousInferred;
        return;
    }

    // class Ranker {} — the class name
    if (node.type === "ClassDeclaration" && node.id) {
        const binding = makeBinding(node.id, "declaration", "class");
        state.classBindings.set(node.id.range[0], binding);
        stack[stack.length - 1]!.declarations.push(binding);
    }

    // score(result) {} — the name lives on node.key, the params on node.value.
    // That value is an anonymous FunctionExpression (id is always null for a
    // method), so the function branch can't name it from node.id; for anonymous
    // functions it falls back to currentFeedTarget instead. Point that at the
    // binding we just made and walk the value ourselves, so the params (and,
    // via currentFunction, the returns) land on the method. Same
    // save/set/walk/restore shape VariableDeclarator uses for `const f = () => {}`.
    if (node.type === "MethodDefinition" || node.type === "TSAbstractMethodDefinition") {
        // An overload signature (`m(a: string): void;`), an abstract method or
        // a `declare class` member has no body. It declares no method of its
        // own — counting each signature as one made every overloaded method
        // look like two, and two candidates resolve to neither — and its
        // parameters are types, not values. Only a computed key is read.
        if (node.value.type === "TSEmptyBodyFunctionExpression") {
            if (node.computed) walkVariables(node.key, results, stack);
            return;
        }

        // class R { [name]() {} } — a computed key is an expression, not the
        // method's name. Binding it would declare something called "name",
        // which is the variable being read, not the method it names (and the
        // real name isn't knowable until runtime). So walk the key as an
        // ordinary expression instead, letting `name` resolve to its own
        // declaration and record a use there.
        if (node.computed) {
            walkVariables(node.key, results, stack);
            state.nextFunctionIsMethod = true;
            walkVariables(node.value, results, stack);
            return;
        }

        const methodBinding = makeBinding(node.key, "declaration", "function");
        // `#m() {}` is named `#m`: a different member from a public `m` (gap 25).
        if (node.key.type === "PrivateIdentifier") methodBinding.name = `#${node.key.name}`;
        // Which class it belongs to — this is what gap 1's resolution reads.
        methodBinding.methodOf = state.classStack[state.classStack.length - 1];
        // Straight into the results, not into a scope: see `methodBindings`.
        results.declarations.push(methodBinding);
        state.methodBindings.push({ binding: methodBinding, scope: stack[stack.length - 1]! });
        state.nextFunctionIsMethod = true;

        const previous = state.currentFeedTargets; // save the old value
        const previousInferred = state.currentFeedsInferred;
        state.currentFeedTargets = [methodBinding]; // set
        state.currentFeedsInferred = false;         // the method names its own target
        walkVariables(node.value, results, stack); // walk
        state.currentFeedTargets = previous; // restore
        state.currentFeedsInferred = previousInferred;
        // `get req(): HonoRequest` — reading `x.req` gives a HonoRequest (gap 20).
        if (node.kind === "get") {
            const typeName = typeNameOf(node.value.returnType);
            if (typeName) methodBinding.typeName = typeName;
        }
        if (node.kind === "constructor" && methodBinding.methodOf !== undefined) {
            state.constructorParams.set(methodBinding.methodOf, { params: methodBinding.params ?? [], slots: methodBinding.slots ?? [] });
        }
        return; // node.key is the declaration itself, nothing to resolve there.
    }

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
    if (node.type === "AssignmentExpression") {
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
        return;
    }

    if (node.type === "MemberExpression") {
        // Gap 20: `this.x` reads the field, and carries it wherever the
        // expression around it goes — the same stamp an identifier gets.
        const name = node.object.type === "ThisExpression" && !node.computed && state.thisClass !== null
            ? fieldNameOf(node.property)
            : undefined;
        if (name !== undefined) {
            const use = makeUse(node.property);
            use.name = name;
            if (state.currentFeedTargets.length > 0) {
                use.feeds = state.currentFeedTargets.map(t => stampedFeed(t));
            }
            state.fieldReads.push({ cls: state.thisClass!, use, inReturnStatement: state.inReturnStatement, fn: state.currentFunction });
            return;
        }
        // `o.x` with any other receiver: `o`'s field, once its class is known.
        // `o` itself is still read below, as it always was.
        const memberName = node.computed ? undefined : fieldNameOf(node.property);
        if (memberName !== undefined) {
            const use = makeUse(node.property);
            use.name = memberName;
            if (state.currentFeedTargets.length > 0) {
                use.feeds = state.currentFeedTargets.map(t => stampedFeed(t));
            }
            state.memberReads.push({
                object: node.object, name: memberName, use, chain: chainOf(stack), thisClass: state.thisClass,
                inReturnStatement: state.inReturnStatement, fn: state.currentFunction,
            });
        }
        walkVariables(node.object, results, stack);
        if (node.computed) walkVariables(node.property, results, stack);
        return;
    }

    // TS-only declarations: interface Config, type Result
    // return to avoid getting TS declarations treated as references
    // Note: enum needs a separate handling since there could be variables inside
    if (
        node.type === "TSInterfaceDeclaration" ||
        node.type === "TSTypeAliasDeclaration"
    ) {
       const typeBinding = makeBinding(node.id, "declaration", "type");
       // `type H = (c: Ctx, next: Next) => …` — what each parameter is.
       if (node.type === "TSTypeAliasDeclaration" && node.typeAnnotation.type === "TSFunctionType") {
           typeBinding.fnParamTypes = node.typeAnnotation.params.map((param) =>
               "typeAnnotation" in param ? typeNameOf(param.typeAnnotation) : undefined);
       }
       stack[stack.length - 1]!.declarations.push(typeBinding);
       return;
    }

    // For Enums, only go into the declared variables. 
    // (variables are in the `initializer` prop)
    if (node.type === "TSEnumDeclaration") {
        stack[stack.length - 1]!.declarations.push(makeBinding(node.id, "declaration", "type"));
        for (const member of node.body.members) {
            walkVariables(member.initializer!, results, stack);
        }
        return;
    }

    // Don't recurse into TypeAnnotation since it's just noise
    // and incorrectly puts the variable into uses array.
    //
    // Gap 15 — TSTypeAnnotation alone wasn't enough. It covers `x: T`, but type
    // space is reachable by several other routes that never pass through an
    // annotation node, and each one was handing the walker an identifier to
    // look up in the *value* scope chain:
    //
    //   function f<T>(x: T)      TSTypeParameter    — the `<T>` declaration
    //   const y = z as Foo       TSTypeReference    — every use of a type name
    //   const x = o as const     TSTypeReference    — yes, `const` is one
    //   foo<Bar>(1)              TSTypeReference    — call type arguments
    //   class D implements I     TSClassImplements  — no runtime effect
    //
    // On Hono `T` was the single most unresolved name (120), with E, P, S,
    // BasePath and JSX behind it — and where a value of the same name exists,
    // the leak isn't just noise, it's a phantom use pointing at a variable the
    // type never referred to.
    //
    // What must NOT be skipped, and isn't: `class D extends B` puts `B` on the
    // ClassDeclaration itself, and a superclass is a real runtime value. Same
    // for the left-hand side of `as` / `satisfies` / `!`, which live on their
    // own nodes rather than inside the type. Only the type halves go.
    if (
        node.type === "TSTypeAnnotation" ||
        node.type === "TSTypeParameter" ||
        node.type === "TSTypeReference" ||
        node.type === "TSClassImplements"
    ) {
        return;
    }

    // 4. plain object — recurse into every value.
    //
    // This is also the default handler for every node type without a branch
    // above. A bare expression statement — `rank(query)` — needs no case of
    // its own for exactly that reason: nothing in it declares anything, so
    // recursing generically makes every identifier inside it a use, which is
    // the correct answer.
    // A class's methods record which class they belong to, and inside its body
    // `this` is that class — field initialisers and arrows included.
    const isClass = node.type === "ClassDeclaration" || node.type === "ClassExpression";
    if (isClass) {
        const id = node.id ? node.id.range[0] : node.range[0];
        state.classStack.push(id);
        if (node.superClass?.type === "Identifier") {
            state.classSupers.set(id, { name: node.superClass.name, chain: chainOf(stack) });
            const binding = state.classBindings.get(id);
            if (binding) binding.superName = node.superClass.name;
        }
        state.savedThisClasses.push(state.thisClass);
        state.thisClass = id;
        // `const C = class { constructor(p) {} }` — `new C(x)` finds `C`, the
        // variable, so that is where the constructor's parameters go.
        if (node.type === "ClassExpression" && state.currentFeedTargets.length === 1 && state.currentFeedTargets[0]!.kind === "variable") {
            state.classBindings.set(id, state.currentFeedTargets[0]!);
        }
    }

    for (const value of Object.values(node)) {
        walkVariables(value, results, stack);
    }

    if (isClass) {
        state.classStack.pop();
        state.thisClass = state.savedThisClasses.pop() ?? null;
    }

        // AFTER the Object.values loop (pop):
    if (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression") {
        trace("scope", "leave function — its declarations move into the results list", -1);
        // get the top list
        const closing = stack[stack.length - 1]!;
        // Restore feed targets and function context when leaving a function scope
        state.currentFeedTargets = closing.savedFeedTargets ?? [];
        state.currentFeedsInferred = closing.savedFeedsInferred ?? false;
        state.currentFunction = closing.savedFunction ?? null;
        state.thisClass = closing.savedThisClass ?? null;

        // save the top list in results
        results.declarations.push(...closing.declarations);
        // pop it from the stack (stops being findable)
        stack.pop();
    }
    
    if (node.type === "BlockStatement") {
        trace("scope", "leave block — its declarations move into the results list", -1);
        const closing = stack[stack.length - 1]!;
        state.currentFeedTargets = closing.savedFeedTargets;
        state.currentFeedsInferred = closing.savedFeedsInferred ?? false;
        state.currentFunction = closing.savedFunction;
        results.declarations.push(...closing.declarations);
        stack.pop();
    }
}

// A binding position (variable id, function param, catch param) isn't always
// a plain identifier — it can be a destructuring pattern, a default value,
// or a rest element, and these nest inside each other. `kind` is the kind to
// tag every name found beneath this pattern with; `varType` carries the
// var/let/const keyword through to each leaf identifier.
/**
 * The names introduced by the declaration attached to an `export` — the `alpha`
 * in `export const alpha = 1`, the `makeThing` in `export function makeThing`.
 *
 * Separate from `collectPatternNames` because that one builds `Binding`s to put
 * into a scope, and this only needs the strings: the bindings themselves are
 * created by the ordinary walk a moment later, and creating them twice would
 * declare every exported name two times over.
 */
function exportedDeclarationNames(declaration: TSESTree.Node | null | undefined): string[] {
    if (!declaration) return [];
    const node = declaration as any;
    // export const a = 1, b = 2 — and destructuring patterns, which really do
    // export every leaf name: `export const { a, b } = obj` publishes both.
    if (node.type === "VariableDeclaration") {
        const found: Binding[] = [];
        for (const declarator of node.declarations) {
            collectPatternNames(declarator.id, found, "variable");
        }
        return found.map((binding) => binding.name);
    }
    // function / class / type / interface / enum — one name, on `id`.
    return node.id?.name ? [node.id.name] : [];
}

export function collectPatternNames(pattern: TSESTree.Node | null, declarations: Binding[], kind: Kind, varType = "") {
    if (pattern === null || pattern === undefined) {
        return;
    }

    switch (pattern.type) {
        // If the type is an identifier, it makes a Binding with a "declaration" tag
        // (because the variable is being declared)
        case "Identifier": {
            trace("declare", `${pattern.name} (${kind}) at offset ${pattern.range[0]}`);
            const binding = makeBinding(pattern, "declaration", kind, varType);
            const typeName = typeNameOf(pattern.typeAnnotation);
            if (typeName) binding.typeName = typeName;
            declarations.push(binding);
            break;
        }

        // { query, limit = 10 } — each property's value is itself a pattern;
        // { ...rest } shows up as a RestElement among the properties
        case "ObjectPattern":
            for (const prop of pattern.properties) {
                if (prop.type === "Property") {
                    collectPatternNames(prop.value, declarations, kind, varType);
                } else {
                    collectPatternNames(prop, declarations, kind, varType); // RestElement
                }
            }
            break;


        case "ArrayPattern":
            for (const element of pattern.elements) {
                collectPatternNames(element, declarations, kind, varType);
            }
            break;

        // y = 5 — the name lives on the left, the default on the right
        case "AssignmentPattern":
            collectPatternNames(pattern.left, declarations, kind, varType);
            break;

        // ...args
        case "RestElement":
            collectPatternNames(pattern.argument, declarations, kind, varType);
            break;

        // constructor(private x) — still a parameter, in its position. Missing
        // it shifted every later argument onto the wrong parameter.
        case "TSParameterProperty":
            collectPatternNames(pattern.parameter, declarations, kind, varType);
            break;
    }
}
