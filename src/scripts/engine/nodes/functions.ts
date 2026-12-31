/**
 * Functions: opening and closing a function's scope, and calls (`f(x)`,
 * `new C(x)`, `o.m(x)`), which match arguments to parameters.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Binding, ParamSlot, Results, Scope, Use } from "../../types";
import { declareField, functionTypeIn, receiverOf, STORING_METHODS, thisFieldOf, throughWriteTarget, typeNameOf } from "../classes";
import { slotOf } from "../params";
import { chainOf, makeBinding, placeholder } from "../scope";
import { ARG_WRAPPERS, stampedFeeds, markReturn } from "../shapes";
import { type CallSite, state } from "../state";
import { trace } from "../trace-hook";
import { attachUse, feedOf, makeUse } from "../uses";
import { conditionsHere } from "../conditions";
import { collectPatternNames, walkVariables } from "../walk";

// Functions: declaration, expression, arrow.
// The function's own name plus every param (params can be defaults,
// rest, or destructuring patterns).
export function enterFunction(node: TSESTree.FunctionDeclaration | TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression, results: Results, stack: Scope[]): void {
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
    // A function nothing names (`{ fn: (x) => … }`, `apply((x) => …)`,
    // `return (x) => …`) is a value like any other: it gets a node of its own,
    // and goes wherever the expression it is in goes, so a call through
    // whatever ends up holding it can find it (see functionValues).
    // `const f = () => …` needs none: f is the function.
    if (!funcBinding && node.type !== "FunctionDeclaration") {
        funcBinding = anonymousFunction(node, results);
    } else if (ownName) {
        flowsAsValue(ownName, node);
    }

    // Build a parameter list with type Binding, THIS is the list that
    // needs to be separate from the stack list. 
    // Fill in the param list 
    const paramDeclarations: Binding[] = [];
    const slots: ParamSlot[] = [];
    // `function f(this: T, x)`: `this` is a type annotation, not a parameter —
    // the first argument goes to `x`.
    const params = node.params.filter((p) => !(p.type === "Identifier" && p.name === "this"));
    for (const param of params) {
        const before = paramDeclarations.length;
        collectPatternNames(param, paramDeclarations, "param", "N/A");
        slots.push(slotOf(param, paramDeclarations.slice(before)));
    }
    // `...rest` takes every argument from its position on (gap 25).
    const restNode = params[params.length - 1];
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
            if (!only || only.typeName || slot.keys || slot.rest) return;
            // Written out: the type at that position is the parameter's own.
            if (typeof declaredAs !== "string") {
                const typeName = typeNameOf((declaredAs.params[index] as { typeAnnotation?: TSESTree.TSTypeAnnotation } | undefined)?.typeAnnotation);
                if (typeName) only.typeName = typeName;
                return;
            }
            only.contextType = { alias: declaredAs, index };
        });
    }
    // `(): H => async (c) => …` — an arrow's expression body is what it returns.
    const returnsType = functionTypeIn(node.returnType);
    if (returnsType && (node.body?.type === "ArrowFunctionExpression" || node.body?.type === "FunctionExpression")) {
        state.functionTypeOf.set(node.body, returnsType);
    }
    // An inline function's parameters, for `xs.map((x) => …)` (see visitCall).
    if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") state.callbackSlots.set(node, slots);
    // if there is a funcBinding, set it to the filled paramDeclarations list.
    if (funcBinding) {
        funcBinding.params = paramDeclarations;
        funcBinding.slots = slots;
        // Where the body ends, so a line can be placed inside its function.
        if (node.loc) funcBinding.endLine = node.loc.end.line;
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
        savedInReturn: state.inReturnStatement,
        savedThisClass: state.thisClass,
        fnReturnType: functionTypeIn(node.returnType) ?? null,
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
    // Only this function's own `return`s (or arrow body) return from it.
    state.inReturnStatement = false;
}

/** The node for a function nothing names, and its use as a value. */
function anonymousFunction(node: TSESTree.FunctionExpression | TSESTree.ArrowFunctionExpression, results: Results): Binding {
    const binding = makeBinding({ name: "(anonymous)", loc: node.loc, range: node.range }, "declaration", "function", "N/A");
    // Not in any scope: nothing can look it up by name. A node only when it
    // goes somewhere — `xs.map((x) => …)`'s callback is the call's business.
    if (flowsAsValue(binding, node)) results.declarations.push(binding);
    return binding;
}

/**
 * The function expression `node` read as a value, where it stands: stored in
 * an object, passed as an argument, returned. A callback whose items the walk
 * already hands out (`xs.map((x) => …)`) is the call's business, not a value.
 */
function flowsAsValue(binding: Binding, node: TSESTree.Node): boolean {
    const parent = state.ancestors[state.ancestors.length - 2];
    if (parent?.type === "CallExpression" && parent.arguments[0] === node && parent.callee.type === "MemberExpression" &&
        !parent.callee.computed && parent.callee.property.type === "Identifier" && RESULT_IS_CALLBACKS.has(parent.callee.property.name)) {
        return resultOfCallback(binding, node, parent);
    }
    if (parent?.type === "CallExpression" && (parent.arguments as TSESTree.Node[]).includes(node) &&
        parent.callee.type === "MemberExpression" && !parent.callee.computed &&
        parent.callee.property.type === "Identifier" && ITEM_PARAMS[parent.callee.property.name] !== undefined) return false;
    const use: Use = { name: binding.name, line: node.loc?.start.line ?? -1, start: node.range[0], file: state.currentFile };
    markReturn(use);
    if (state.currentFeedTargets.length > 0) use.feeds = stampedFeeds(state.currentFeedTargets);
    if (!use.feeds && !state.inReturnStatement) return false;
    const when = conditionsHere();
    if (when.length > 0) use.when = when;
    attachUse(binding, use, state.inReturnStatement, state.currentFunction);
    return true;
}

/**
 * `p.then(cb)`'s value is what cb returns: cb's result lands where the call
 * does, at that call. The argument's own placeholder is passed by: it would
 * only send the function itself there, as a guess.
 */
function resultOfCallback(binding: Binding, node: TSESTree.Node, call: TSESTree.CallExpression): boolean {
    const pending = state.pendingCalls.find((p) => p.id === state.currentFeedTargets[0]?.start);
    const targets = pending?.fallback ?? [];
    const top = state.ancestors.length - 2;   // the call
    const use: Use = { name: binding.name, line: node.loc?.start.line ?? -1, start: node.range[0], file: state.currentFile, call: call.range[0] };
    markReturn(use, "result", top);
    if (targets.length > 0) use.feeds = stampedFeeds(targets, "result", top);
    if (!use.feeds && !state.inReturnStatement) return false;
    const when = conditionsHere();
    if (when.length > 0) use.when = when;
    attachUse(binding, use, state.inReturnStatement, state.currentFunction);
    return true;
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
/**
 * Methods that call their callback with each item of the receiver, and which
 * of the callback's parameters gets the item: `reduce((sum, item) => …)` puts
 * it second, `sort((a, b) => …)` in both.
 */
const ITEM_PARAMS: Record<string, number[]> = {
    map: [0], flatMap: [0], filter: [0], forEach: [0], find: [0], findIndex: [0], findLast: [0],
    findLastIndex: [0], some: [0], every: [0], reduce: [1], reduceRight: [1], sort: [0, 1], toSorted: [0, 1],
    // `p.then((v) => …)`: what p resolves to, whole — not an item of it.
    then: [0],
};

/** Calls whose callback gets the receiver whole, not one of its items. */
const WHOLE_RECEIVER = new Set(["then"]);
/** `p.then(cb)`, `p.catch(cb)`: what the call gives back is what cb returns. */
const RESULT_IS_CALLBACKS = new Set(["then", "catch"]);

export function isPromiseResolve(node: TSESTree.Node): node is TSESTree.CallExpression {
    return node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed &&
        node.callee.object.type === "Identifier" && node.callee.object.name === "Promise" &&
        node.callee.property.type === "Identifier" && node.callee.property.name === "resolve" && node.arguments.length === 1;
}

/** The callback parameters a call like `xs.map((x) => …)` puts xs's items in.
 *  Empty unless the callback is written inline, so its parameters are known. */
function itemTargets(node: TSESTree.CallExpression | TSESTree.NewExpression, calleeName: string | undefined): Binding[] {
    if (node.type !== "CallExpression" || calleeName === undefined || !Object.hasOwn(ITEM_PARAMS, calleeName)) return [];
    const callback = node.arguments[0];
    if (!callback || (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression")) return [];
    const slots = state.callbackSlots.get(callback);
    if (!slots) return [];
    return ITEM_PARAMS[calleeName]!.flatMap((index) => {
        const slot = slots[index];
        return slot && !slot.rest ? slot.names : [];
    });
}

/** Promise methods that hand on what the call gave: `send(x).catch(log)`. */
const CHAINED = new Set(["then", "catch", "finally"]);

/**
 * Whether what takes the call's result takes only part of it: a property of
 * it (`f(x).a`), or pieces of it through a pattern (`const { a } = f(x)`,
 * `[b] = f(x)`). Awaiting or casting it on the way keeps it whole.
 */
function resultInPart(node: TSESTree.CallExpression | TSESTree.NewExpression): boolean {
    const ancestors = state.ancestors;
    let child: TSESTree.Node = node;
    for (let i = ancestors.length - 1; i >= 0; i--) {
        const parent = ancestors[i]!;
        if (parent === child) continue;
        if (parent.type === "AwaitExpression" || parent.type === "ChainExpression" || parent.type === "TSNonNullExpression" ||
            parent.type === "TSAsExpression" || parent.type === "TSSatisfiesExpression" || parent.type === "TSTypeAssertion") {
            child = parent;
            continue;
        }
        if (parent.type === "MemberExpression") return parent.object === child;
        // Declarators are walked from their declaration, which is the parent here.
        if (parent.type === "VariableDeclarator") return parent.init === child && parent.id.type !== "Identifier";
        if (parent.type === "VariableDeclaration") return parent.declarations.some((d) => d.init === child && d.id.type !== "Identifier");
        if (parent.type === "AssignmentExpression") return parent.right === child && (parent.left.type === "ObjectPattern" || parent.left.type === "ArrayPattern");
        return false;
    }
    return false;
}

/**
 * True when nothing takes the call's result: it is a statement of its own,
 * once `await`, `void`, `!`-free wrappers and `.then`/`.catch` chains are
 * looked through. `if (has(x))` uses its result; `log(x);` doesn't.
 */
function resultDiscarded(node: TSESTree.CallExpression | TSESTree.NewExpression): boolean {
    const ancestors = state.ancestors;
    let child: TSESTree.Node = node;
    for (let i = ancestors.length - 1; i >= 0; i--) {
        const parent = ancestors[i]!;
        if (parent === child) continue;
        if (parent.type === "ExpressionStatement") return true;
        if (parent.type === "AwaitExpression" || parent.type === "ChainExpression" ||
            parent.type === "TSNonNullExpression" || parent.type === "TSAsExpression" ||
            (parent.type === "UnaryExpression" && parent.operator === "void")) {
            child = parent;
            continue;
        }
        // `send(x).catch(log)`: the chain's own call is the statement. The
        // receiver is walked straight from the call, skipping the member.
        if (parent.type === "CallExpression" && parent.callee.type === "MemberExpression" &&
            parent.callee.object === child && !parent.callee.computed &&
            parent.callee.property.type === "Identifier" && CHAINED.has(parent.callee.property.name)) {
            child = parent;
            continue;
        }
        return false;
    }
    return false;
}

/** Returns true when the walk should not go on into this node's children. */
export function visitCall(node: TSESTree.CallExpression | TSESTree.NewExpression, results: Results, stack: Scope[]): boolean {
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
    } else if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.computed) {
        // `handlers["a"](x)`, `handlers[k](x)`: no method to look up, but a
        // call through a value all the same (see valueCalleeOf).
        calleeName = node.callee.property.type === "Literal" && typeof node.callee.property.value === "string"
            ? node.callee.property.value
            : "[]";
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
        return true;
    }

    // `this.items.push(x)`, `this.cache.set(k, v)`: when the call resolves
    // to no method of ours, the arguments go into the field's value. A
    // field whose class has its own `add` calls that instead — so this is
    // the call's fallback, decided in resolvePendingCalls, not a shortcut.
    const storing = node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
        calleeName !== undefined && STORING_METHODS.has(calleeName);
    const storedInto = storing ? thisFieldOf((node.callee as TSESTree.MemberExpression).object) : undefined;
    // Any other receiver (`xs.push(v)`, `o.cache.set(k, v)`): its elements.
    const storedOn = storing && storedInto === undefined ? (node.callee as TSESTree.MemberExpression).object : undefined;
    // `set(k, v)` stores the value; the key is only how to find it again.
    const stores = (argIndex: number) => calleeName !== "set" || argIndex === 1;

    // `Promise.resolve(x)` is x, once awaited: walked as if the call weren't there.
    if (isPromiseResolve(node)) {
        for (const arg of node.arguments) walkVariables(arg, results, stack);
        return true;
    }

    if (calleeName !== undefined) {
        // Resolved after the walk (resolvePendingCalls), never here: see
        // CallSite. Every argument gets a placeholder target in the meantime.
        const site: CallSite = {
            start: node.range[0],
            name: calleeName,
            chain: superChain ?? chainOf(stack),
            receiver: node.callee.type === "MemberExpression" ? receiverOf(node.callee.object) : undefined,
            thisClass: state.thisClass,
            callee: node.callee,
            line: node.loc.start.line,
            ...(resultDiscarded(node) && { discarded: true as const }),
            ...(resultInPart(node) && { partial: true as const }),
        };

        for (let argIndex = 0; argIndex < node.arguments.length; argIndex++) {
            const save = state.currentFeedTargets;
            const saveInferred = state.currentFeedsInferred;
            // Gaps 16 and 19 both started here as special cases: an imported
            // callee, and one declared later. With every callee resolved
            // after the walk, they are the general case.
            const target = placeholder(calleeName, node.range[0]);
            // Where a stored argument goes; each piece of `push({ body: x })` too.
            const storeFields = {
                ...(storedInto !== undefined && stores(argIndex) && { storeTarget: throughWriteTarget(storedInto, save, true, false) }),
                ...(storedOn !== undefined && stores(argIndex) && { storeOn: storedOn }),
                ...(storing && !stores(argIndex) && { storesNothing: true as const }),
            };
            state.pendingCalls.push({ site, argIndex, id: target.start, fallback: save, ...storeFields });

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
            if (arg) {
                walkArgument(arg, (key) => {
                    if (key === undefined) return target;
                    const piece = placeholder(calleeName, node.range[0]);
                    state.pendingCalls.push({ site, argIndex, id: piece.start, fallback: save, key, ...storeFields });
                    return piece;
                }, results, stack);
            }
            state.currentFeedTargets = save;
            state.currentFeedsInferred = saveInferred;
        }

        // This block ensures that all sub-expressions of the function call's callee are visited.
        // For member expressions (e.g., obj.method()), both the object ('obj') and the property ('method') could reference identifiers or expressions that should be walked.
        // For other callee types (e.g., identifier, function expression), just walk the callee itself.
        if (node.callee.type === "MemberExpression") {
            // Walk the object part of the member expression (e.g., 'obj' in 'obj.method').
            // For `xs.map((x) => …)`, its items also land in the callback's `x`.
            const items = itemTargets(node, calleeName);
            if (items.length > 0) state.itemCalls.push({ call: node, targets: items, ...(WHOLE_RECEIVER.has(calleeName) && { whole: true }) });
            try {
                walkVariables(node.callee.object, results, stack);
            } finally {
                if (items.length > 0) state.itemCalls.pop();
            }
            // `handlers[k](x)`: the key only picks which function is called.
            if (node.callee.computed) {
                const saved = state.currentFeedTargets;
                state.currentFeedTargets = [];
                walkVariables(node.callee.property, results, stack);
                state.currentFeedTargets = saved;
            }
            // The method name is a use too, but of whatever *method* the call
            // resolves to — not of anything in scope that shares the name,
            // which is how `Bun.file()` used to record a use of a local
            // `file`. So it is built here and resolved with the call.
            const property = node.callee.property;
            const use = node.callee.computed
                ? { name: calleeName, line: property.loc.start.line, start: property.range[0], file: state.currentFile }
                : makeUse(property);
            markReturn(use, "result");
            if (state.currentFeedTargets.length > 0) {
                use.feeds = stampedFeeds(state.currentFeedTargets, "result");
            }
            use.call = node.range[0];
            state.pendingCallees.push({ site, use, inReturnStatement: state.inReturnStatement, fn: state.currentFunction });
        } else {
            // For non-member calls, walk the callee (could be identifier or another expression)
            state.currentCallee = { identifier: node.callee, call: node.range[0] };
            walkVariables(node.callee, results, stack);
        }
        state.currentCallee = null;
        return true;
    }
    return false;
}

/**
 * Gap 26: `f({ title: t, text: x })` — each property is its own argument
 * piece, so a destructured `{ title, text }` gets `t` and `x` apart, and a
 * parameter `o` gets x at `.text`. The same object literal passed on by what
 * only decides whether it is passed — `f(c && { … })`, `f(c ? { … } : undefined)`,
 * `f({ ...(c && { … }), z })`, `f({ … } as Opts)` — keeps its keys too: the
 * object is conditional there, not computed. Tests (`c`) and anything that
 * isn't an object literal are walked as the whole argument, as before.
 *
 * The nodes crossed are pushed as ancestors, so each piece keeps the
 * conditions it is passed under, and `flowHere` (see `argPieceAt`) sees the
 * same path this takes. `pieceFor(key)` gives the target for one key, or for
 * the whole argument when there is none (a spread of anything else, a
 * computed key).
 */
function walkArgument(node: TSESTree.Node, pieceFor: (key: string | undefined) => Binding, results: Results, stack: Scope[]): void {
    const whole = (n: TSESTree.Node) => {
        state.currentFeedTargets = [pieceFor(undefined)];
        state.currentFeedsInferred = false;
        walkVariables(n, results, stack);
    };
    const within = (n: TSESTree.Node, inside: () => void) => {
        state.ancestors.push(n);
        try { inside(); } finally { state.ancestors.pop(); }
    };
    const pieces = (n: TSESTree.Node): void => {
        if (n.type === "ObjectExpression") {
            within(n, () => {
                for (const prop of n.properties) {
                    if (prop.type === "SpreadElement") {
                        within(prop, () => pieces(prop.argument));
                        continue;
                    }
                    // A JSX spread (nodes/jsx.ts) stays whole, as any spread of a non-object does.
                    const key = prop.type === "Property" && !prop.computed
                        ? (prop.key.type === "Identifier" ? prop.key.name
                            : prop.key.type === "Literal" ? String(prop.key.value) : undefined)
                        : undefined;
                    if (key === undefined) {
                        whole(prop);
                        continue;
                    }
                    state.currentFeedTargets = [pieceFor(key)];
                    state.currentFeedsInferred = false;
                    within(prop, () => walkVariables(prop.value, results, stack));
                }
            });
        } else if (n.type === "LogicalExpression") {
            within(n, () => { whole(n.left); pieces(n.right); });
        } else if (n.type === "ConditionalExpression") {
            within(n, () => { whole(n.test); pieces(n.consequent); pieces(n.alternate); });
        } else if (ARG_WRAPPERS.has(n.type)) {
            within(n, () => {
                pieces((n as TSESTree.TSAsExpression).expression);
                const type = (n as TSESTree.TSAsExpression).typeAnnotation;
                if (type) whole(type);
            });
        } else {
            whole(n);
        }
    };
    pieces(node);
}

    // AFTER the Object.values loop (pop):
export function leaveFunction(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    trace("scope", "leave function — its declarations move into the results list", -1);
    // get the top list
    const closing = stack[stack.length - 1]!;
    // Restore feed targets and function context when leaving a function scope
    state.currentFeedTargets = closing.savedFeedTargets ?? [];
    state.currentFeedsInferred = closing.savedFeedsInferred ?? false;
    state.currentFunction = closing.savedFunction ?? null;
    state.inReturnStatement = closing.savedInReturn ?? false;
    state.thisClass = closing.savedThisClass ?? null;

    // save the top list in results
    results.declarations.push(...closing.declarations);
    // pop it from the stack (stops being findable)
    stack.pop();
}
