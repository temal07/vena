/**
 * Classes: declaring one, entering and leaving its body, fields and methods.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Results, Scope } from "../../types";
import { declareField, fieldNameOf, functionTypeIn, newedClassOf, typeNameOf } from "../classes";
import { chainOf, makeBinding } from "../scope";
import { state } from "../state";
import { walkVariables } from "../walk";

// class R { x = init } — gap 20. The key is the field's name, not a read
// of anything (it used to be walked as one, so `x = 1` recorded a use of
// whatever `x` was in scope). The initialiser feeds the field. A static
// property isn't an instance field: only its value is walked.
export function visitPropertyDefinition(node: TSESTree.PropertyDefinition | TSESTree.TSAbstractPropertyDefinition, results: Results, stack: Scope[]): void {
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
        const declared = functionTypeIn(node.typeAnnotation);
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
}

// class Ranker {} — the class name
export function declareClass(node: TSESTree.ClassDeclaration, results: Results, stack: Scope[]): void {
    if (!node.id) return;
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
export function visitMethodDefinition(node: TSESTree.MethodDefinition | TSESTree.TSAbstractMethodDefinition, results: Results, stack: Scope[]): void {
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
        // Reading it calls it: what is read is its result, never the function.
        methodBinding.getter = true;
        const typeName = typeNameOf(node.value.returnType);
        if (typeName) methodBinding.typeName = typeName;
    }
    if (node.kind === "constructor" && methodBinding.methodOf !== undefined) {
        state.constructorParams.set(methodBinding.methodOf, { params: methodBinding.params ?? [], slots: methodBinding.slots ?? [] });
    }
}

export function enterClass(node: TSESTree.ClassDeclaration | TSESTree.ClassExpression, results: Results, stack: Scope[]): void {
    const id = node.id ? node.id.range[0] : node.range[0];
    state.classStack.push(id);
    if (node.superClass?.type === "Identifier") {
        state.classSupers.set(id, { name: node.superClass.name, chain: chainOf(stack) });
        const binding = state.classBindings.get(id);
        if (binding) binding.superName = node.superClass.name;
    }
    // `class R implements Router<T>`: a call on a Router can reach R's method.
    const parents = (node.implements ?? []).flatMap((i) => i.expression.type === "Identifier" ? [i.expression.name] : []);
    const declared = state.classBindings.get(id);
    if (declared && parents.length > 0) declared.typeParents = parents;
    state.savedThisClasses.push(state.thisClass);
    state.thisClass = id;
    // `const C = class { constructor(p) {} }` — `new C(x)` finds `C`, the
    // variable, so that is where the constructor's parameters go.
    if (node.type === "ClassExpression" && state.currentFeedTargets.length === 1 && state.currentFeedTargets[0]!.kind === "variable") {
        state.classBindings.set(id, state.currentFeedTargets[0]!);
    }
}

export function leaveClass(node: TSESTree.Node, results: Results, stack: Scope[]): void {
    state.classStack.pop();
    state.thisClass = state.savedThisClasses.pop() ?? null;
}
