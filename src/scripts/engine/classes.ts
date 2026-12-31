/**
 * Classes: methods, fields and `this`, and working out which class an
 * expression is an instance of, so `o.m(x)` reaches the right method.
 */
import { pathOfKeys } from "./paths";
import { BUILTIN_METHODS, KNOWN_GLOBALS } from "../globals";
import type { Binding, ForeignReceiver, FunctionType, Results, Scope } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { isAbsolute } from "path";
import { lookup, makeBinding, placeholder } from "./scope";
import { type CallSite, type Feed, type MethodAnswer, type Receiver, state } from "./state";
import { trace } from "./trace-hook";
import { attachUse, feedOf } from "./uses";


export function receiverOf(object: TSESTree.Node): Receiver {
    if (object.type === "ThisExpression") return { kind: "this" };
    if (object.type === "Identifier") return { kind: "name", name: object.name };
    return { kind: "other", node: object };
}

/** Every method called `name` visible from `chain` — all of them, not the
 *  nearest, because which class a receiver holds is the open question. */
function methodsNamed(name: string, chain: Scope[]): Binding[] {
    return state.methodBindings
        .filter((m) => m.binding.name === name && chain.includes(m.scope))
        .map((m) => m.binding);
}

/**
 * Class `cls`'s method among `methods`, or failing that the nearest local
 * superclass's. Undefined when it can't be sure: two candidates on one class,
 * or a superclass that isn't a class declared in this file — an imported
 * `Base` may well define the method, so an unrelated class's must not stand in.
 */
function methodOfClass(cls: number, methods: Binding[]): Binding | undefined {
    const seen = new Set<number>();
    let current: number | undefined = cls;
    while (current !== undefined && !seen.has(current)) {
        seen.add(current);
        const owner: number = current;
        const own = methods.filter((m) => m.methodOf === owner);
        if (own.length === 1) return own[0];
        if (own.length > 1) return undefined;
        const parent = state.classSupers.get(owner);
        const holder = parent && lookup(parent.name, parent.chain);
        current = holder?.kind === "class" ? holder.start : undefined;
    }
    return undefined;
}

/**
 * Which method `o.m(x)` calls, without types (gap 1). Each rule answers only
 * when it can be sure, and anything else is left unresolved — which costs an
 * edge, where a guess could invent one.
 *
 *   this.m()     — the enclosing class's `m`, or a local superclass's; nothing
 *                  else, since an unrelated class's `m` is not inherited
 *   C.m()        — class `C`'s own `m`, or a local superclass's
 *   Bun.m()      — a known global's, never ours; any other undeclared receiver
 *                  is a miss
 *   ns.m()       — a package import's members are external; a project
 *                  import's are ours, and not resolved here
 *   anything.m() — the one method called `m`, if there is exactly one and the
 *                  name isn't also a built-in method (`xs.map` could be either).
 *                  A plain function's `this` is anything too.
 */
function resolveMethod(site: CallSite): MethodAnswer {
    const methods = methodsNamed(site.name, site.chain);
    const receiver = site.receiver!;

    if (receiver.kind === "this" && site.thisClass !== null) {
        return { callee: methodOfClass(site.thisClass, methods), external: false };
    }
    // Gap 20: a receiver whose class the code names — `a: A`, `new A()`,
    // `this.req` with `get req(): Req` — calls that class's method or none.
    const typed = receiver.kind === "this" ? undefined : classOfExpr(
        receiver.kind === "name" ? { type: "Identifier", name: receiver.name } as TSESTree.Identifier : receiver.node,
        site.chain, site.thisClass);
    if (typed !== undefined) return { callee: methodOfClass(typed, methods), external: false };
    // Typed by an interface (or type) of this file: every class implementing
    // it, once analyse can see them all. Until then, and if none does, the
    // call reaches what it always did — the one method of that name in scope.
    if (receiver.kind !== "this") {
        const ref = refOfExpr(
            receiver.kind === "name" ? { type: "Identifier", name: receiver.name } as TSESTree.Identifier : receiver.node,
            site.chain, site.thisClass, true);
        if (ref && "localType" in ref) {
            const fallbackCallee = methods.length === 1 && !BUILTIN_METHODS.has(site.name) ? methods[0] : undefined;
            return {
                external: false, unresolved: true,
                foreignReceiver: { kind: "typeImport", imp: ref.localType, path: [] },
                ...(fallbackCallee && { fallbackCallee }),
            };
        }
    }
    // Its class is in another file. An imported class or instance named
    // directly (`C.m()`, `env.m()`) is gap 25's case, below.
    if (receiver.kind !== "this") {
        const foreign = foreignOf(
            receiver.kind === "name" ? { type: "Identifier", name: receiver.name } as TSESTree.Identifier : receiver.node,
            site.chain, site.thisClass);
        if (foreign && !(foreign.kind === "valueImport" && foreign.path.length === 0)) {
            return { external: false, unresolved: true, foreignReceiver: foreign };
        }
    }

    if (receiver.kind === "name") {
        const holder = lookup(receiver.name, site.chain);
        if (!holder) {
            return KNOWN_GLOBALS.has(receiver.name)
                ? { external: true }
                : { external: false, unresolved: true };
        }
        if (holder.kind === "import") {
            // `source` is an absolute path exactly when the import is in-project.
            // Such a receiver may be a class whose `m` is in that file (gap 25),
            // so the call is handed on rather than dropped. A namespace import's
            // member is a function, not a method, and isn't resolved here.
            if (!isAbsolute(holder.source ?? "")) return { external: true };
            return holder.imported === "*"
                ? { external: false, unresolved: true }
                : { external: false, unresolved: true, importReceiver: holder };
        }
        if (holder.kind === "class") {
            return { callee: methodOfClass(holder.start, methods), external: false };
        }
    }
    if (methods.length !== 1 || BUILTIN_METHODS.has(site.name)) return { external: false };
    return { callee: methods[0], external: false };
}

/** The class `cls` extends, when that is a class declared in this file. */
function superclassOf(cls: number): number | undefined {
    const parent = state.classSupers.get(cls);
    const holder = parent && lookup(parent.name, parent.chain);
    return holder?.kind === "class" ? holder.start : undefined;
}

/**
 * Give every class binding the parameters `new` reaches: its own constructor's,
 * or the nearest in-file superclass's — a class with no constructor hands its
 * arguments to its parent's. A chain that leaves the file ends with none, and
 * `new C(x)` passes through, inferred, as an unknown call does.
 */
export function inheritConstructors(): void {
    for (const [cls, binding] of state.classBindings) {
        const seen = new Set<number>();
        for (let c: number | undefined = cls; c !== undefined && !seen.has(c); c = superclassOf(c)) {
            seen.add(c);
            const own = state.constructorParams.get(c);
            if (own) {
                binding.params = own.params;
                binding.slots = own.slots;
                break;
            }
        }
    }
}

/** The name a non-computed member key or property stands for, as a field:
 *  `#x` keeps its `#`, since `this.#x` and `this.x` are different fields. */
export function fieldNameOf(key: TSESTree.Node): string | undefined {
    if (key.type === "Identifier") return key.name;
    if (key.type === "PrivateIdentifier") return `#${key.name}`;
    return undefined;
}

/**
 * The class a type names, by name: `C`, `C<T>`, or a union of one class with
 * `null`/`undefined`. Anything else — `A | B`, `ns.C`, an inline type — names
 * no single class. Whether `C` is a class at all is decided at use.
 */
export function typeNameOf(type: TSESTree.Node | undefined | null): string | undefined {
    if (!type) return undefined;
    if (type.type === "TSTypeAnnotation") return typeNameOf(type.typeAnnotation);
    if (type.type === "TSTypeReference") return type.typeName.type === "Identifier" ? type.typeName.name : undefined;
    if (type.type === "TSUnionType") {
        const rest = type.types.filter((t) => t.type !== "TSNullKeyword" && t.type !== "TSUndefinedKeyword");
        return rest.length === 1 ? typeNameOf(rest[0]) : undefined;
    }
    return undefined;
}

/**
 * The function type an annotation declares: an alias's name (`H`), or the
 * type itself when it is written out — `((c: Context) => R)`, also with
 * `| undefined` beside it. Either says what an unannotated parameter of the
 * function declared with it is.
 */
export function functionTypeIn(type: TSESTree.Node | undefined | null): FunctionType | undefined {
    if (!type) return undefined;
    if (type.type === "TSTypeAnnotation") return functionTypeIn(type.typeAnnotation);
    if (type.type === "TSFunctionType") return type;
    if (type.type === "TSUnionType") {
        const rest = type.types.filter((t) => t.type !== "TSNullKeyword" && t.type !== "TSUndefinedKeyword");
        if (rest.length === 1) return functionTypeIn(rest[0]);
    }
    return typeNameOf(type);
}

/** The class `new C(...)` makes, by name. */
export function newedClassOf(expr: TSESTree.Node | null | undefined): string | undefined {
    if (expr?.type === "NewExpression" && expr.callee.type === "Identifier") return expr.callee.name;
    return undefined;
}

/** Methods that put their arguments into the object they're called on. */
export const STORING_METHODS = new Set(["push", "unshift", "add", "set"]);

/**
 * The field `expr` names, when it is `this.x` — seen through `this.x!` and
 * through a logical assignment `(this.x ??= {})`, whose value is the field's.
 */
export function thisFieldOf(expr: TSESTree.Node): string | undefined {
    if (expr.type === "TSNonNullExpression") return thisFieldOf(expr.expression);
    if (expr.type === "AssignmentExpression" && ["??=", "||=", "&&="].includes(expr.operator)) {
        return thisFieldOf(expr.left);
    }
    if (expr.type === "MemberExpression" && expr.object.type === "ThisExpression" && !expr.computed && state.thisClass !== null) {
        return fieldNameOf(expr.property);
    }
    return undefined;
}

/** A placeholder target for a write through field `name`, resolved in resolveFields. */
export function throughWriteTarget(name: string, fallback: Binding[], fallbackInferred: boolean, keepFallback: boolean): Binding {
    const target = placeholder(name);
    target.kind = "field";
    state.fieldThroughWrites.push({ cls: state.thisClass!, name, id: target.start, fallback, fallbackInferred, keepFallback });
    return target;
}

export function noteFieldName(cls: number, name: string): void {
    let names = state.fieldNames.get(cls);
    if (!names) state.fieldNames.set(cls, names = new Set());
    names.add(name);
}

/** A field declared outright on `cls`, its node at `at` (a key, or the
 *  parameter property). Kept out of every scope; see `declaredFields`. */
export function declareField(cls: number, name: string, at: TSESTree.Node, results: Results): Binding {
    const field = makeBinding(at, "declaration", "field");
    field.name = name;
    field.fieldOf = cls;
    state.declaredFields.set(`${cls}:${name}`, field);
    noteFieldName(cls, name);
    results.declarations.push(field);
    trace("declare", `${name} (field) at offset ${field.start}`);
    return field;
}

/**
 * The class whose field `this.name` in `cls` is: the topmost class up the
 * in-file `extends` chain that declares it, or failing that the topmost that
 * writes it. Topmost, because a subclass writing an inherited field writes the
 * same property. Undefined when nothing in the chain declares or writes it.
 */
function fieldOwner(cls: number, name: string): number | undefined {
    let declared: number | undefined;
    let written: number | undefined;
    const seen = new Set<number>();
    for (let c: number | undefined = cls; c !== undefined && !seen.has(c); c = superclassOf(c)) {
        seen.add(c);
        if (state.declaredFields.has(`${c}:${name}`)) declared = c;
        if (state.fieldNames.get(c)?.has(name)) written = c;
    }
    return declared ?? written;
}

/** The field `name` of class `cls` (or the class it inherits it from), if any. */
function existingField(cls: number, name: string): Binding | undefined {
    const owner = fieldOwner(cls, name);
    return owner === undefined ? undefined : state.resolvedFields.get(`${owner}:${name}`);
}

/** Class `cls`'s getter `name`, which says what it returns (see `typeName`). */
function getterOf(cls: number, name: string): Binding | undefined {
    const getters = state.methodBindings.filter((m) => m.binding.name === name && m.binding.typeName !== undefined);
    return methodOfClass(cls, getters.map((m) => m.binding));
}

/** What a receiver holds: a class in this file, or one in another (gap 20) —
 *  or, asked for a method call, an interface or type of this file. */
type ReceiverRef = { cls: number } | { foreign: ForeignReceiver } | { localType: Binding };

/** An import of this project's code that can name a class or hold an instance. */
function importsOurs(binding: Binding): boolean {
    return binding.kind === "import" && isAbsolute(binding.source ?? "") && binding.imported !== "*";
}

/** What a type name names: a class of this file, an imported one (decided once
 *  the import links), or — for an interface, an alias, nothing — no class. */
function refOfTypeName(name: string, types = false, chain?: Scope[]): ReceiverRef | undefined {
    // A class declared inside a function (`class C {}; new C(x).v`) is in
    // scope where it is read; any other is the file's.
    const near = chain ? lookup(name, chain) : undefined;
    const found = near?.kind === "class" ? near : state.fileScope ? lookup(name, [state.fileScope]) : undefined;
    if (found?.kind === "class") return { cls: found.start };
    if (found && importsOurs(found)) return { foreign: { kind: "typeImport", imp: found, path: [] } };
    if (types && found?.kind === "type") return { localType: found };
    return undefined;
}

/** A parameter typed by the function type it was declared as: that type's
 *  parameter at its position — in this file, or once the import links. */
function refOfContextType({ alias, index }: { alias: string; index: number }): ReceiverRef | undefined {
    const found = state.fileScope ? lookup(alias, [state.fileScope]) : undefined;
    if (found?.kind === "type") {
        const name = found.fnParamTypes?.[index];
        return name ? refOfTypeName(name) : undefined;
    }
    if (found && importsOurs(found)) return { foreign: { kind: "aliasParam", imp: found, index, path: [] } };
    return undefined;
}

/**
 * Gap 20: what the value of `expr` is an instance of, when the code says —
 * `this`, a name whose declaration says (see `typeName`), an imported value,
 * or a field or getter of such a value. Undefined whenever it can't be sure:
 * a missing edge, never one onto an unrelated class's member of the same name.
 */
function refOfExpr(expr: TSESTree.Node, chain: Scope[], thisCls: number | null, types = false): ReceiverRef | undefined {
    switch (expr.type) {
        case "ThisExpression":
            return thisCls === null ? undefined : { cls: thisCls };
        case "TSNonNullExpression":
        case "ChainExpression":
            return refOfExpr(expr.expression, chain, thisCls, types);
        case "Identifier": {
            const found = lookup(expr.name, chain);
            if (!found) return undefined;
            if (importsOurs(found)) return { foreign: { kind: "valueImport", imp: found, path: [] } };
            if (found.typeName) return refOfTypeName(found.typeName, types, chain);
            return found.contextType ? refOfContextType(found.contextType) : undefined;
        }
        case "MemberExpression": {
            if (expr.computed) return undefined;
            const name = fieldNameOf(expr.property);
            // Only the last step may be a type: a field of an interface isn't known.
            const holder = name === undefined ? undefined : refOfExpr(expr.object, chain, thisCls);
            if (!holder || name === undefined || "localType" in holder) return undefined;
            if ("foreign" in holder) return { foreign: { ...holder.foreign, path: [...holder.foreign.path, name] } };
            const typeName = (existingField(holder.cls, name) ?? getterOf(holder.cls, name))?.typeName;
            return typeName ? refOfTypeName(typeName, types) : undefined;
        }
        default:
            return undefined;
    }
}

/** The class in this file `expr` is an instance of; see refOfExpr. */
function classOfExpr(expr: TSESTree.Node, chain: Scope[], thisCls: number | null): number | undefined {
    const ref = refOfExpr(expr, chain, thisCls);
    return ref && "cls" in ref ? ref.cls : undefined;
}

/** `expr`'s receiver when its class is in another file. */
function foreignOf(expr: TSESTree.Node, chain: Scope[], thisCls: number | null): ForeignReceiver | undefined {
    const ref = refOfExpr(expr, chain, thisCls);
    return ref && "foreign" in ref ? ref.foreign : undefined;
}

/**
 * The field node an expression is, when it is one: `o.x` with `o`'s class
 * known — seen through `!` and a logical assignment, as `thisFieldOf` does.
 */
function fieldOfExpr(expr: TSESTree.Node, chain: Scope[], thisCls: number | null): Binding | undefined {
    if (expr.type === "TSNonNullExpression") return fieldOfExpr(expr.expression, chain, thisCls);
    if (expr.type === "AssignmentExpression" && ["??=", "||=", "&&="].includes(expr.operator)) {
        return fieldOfExpr(expr.left, chain, thisCls);
    }
    if (expr.type !== "MemberExpression" || expr.computed) return undefined;
    const name = fieldNameOf(expr.property);
    const cls = name === undefined ? undefined : classOfExpr(expr.object, chain, thisCls);
    return cls === undefined || name === undefined ? undefined : existingField(cls, name);
}

/**
 * `o.k = v` on a plain object — a local name with no class we know: v is now
 * stored in o under `.k`. `o.a.b = v` and `o.a[i] = v` store it somewhere
 * inside `.a`, which is as deep as we track; `o[i] = v`, somewhere in o.
 */
function objectWritten(left: TSESTree.MemberExpression, chain: Scope[], thisCls: number | null): Feed | undefined {
    let root: TSESTree.Node = left;
    let key: string | undefined;
    const keys: (string | undefined)[] = [];   // outermost first
    while (root.type === "MemberExpression" || root.type === "TSNonNullExpression") {
        if (root.type === "TSNonNullExpression") { root = root.expression; continue; }
        key = root.computed ? undefined : fieldNameOf(root.property);
        keys.unshift(key);
        root = root.object;
    }
    if (root.type !== "Identifier") return undefined;
    // A class instance's fields are resolveFields' own business.
    if (classOfExpr(root, chain, thisCls) !== undefined) return undefined;
    const holder = lookup(root.name, chain);
    // An imported object (`state.onTrace = hook`) is written where it is
    // declared: analyse points the feed there.
    if (!holder || (holder.kind !== "variable" && holder.kind !== "param" && !(holder.kind === "import" && !holder.typeOnly))) return undefined;
    const fed = feedOf(holder, false);
    fed.shape = "contained";
    if (key !== undefined) fed.into = key;
    const path = pathOfKeys(keys);
    if (path !== undefined) fed.intoPath = path;
    return fed;
}

/**
 * Gap 20, after the walk: give every field a node, point each write's
 * placeholder at it, and attach each read. A field nothing declares gets its
 * node at its first write in the owning class's chain — a real identifier
 * position, so its id can't collide with a declaration's.
 */
export function resolveFields(results: Results): Map<number, Feed[]> {
    const answers = new Map<number, Feed[]>();
    const fields = new Map(state.declaredFields);
    state.resolvedFields = fields;
    const fieldFor = (cls: number, name: string, at?: TSESTree.Node): Binding | undefined => {
        const owner = fieldOwner(cls, name);
        if (owner === undefined) return undefined;
        const key = `${owner}:${name}`;
        let field = fields.get(key);
        if (!field && at) {
            field = makeBinding(at, "declaration", "field");
            field.name = name;
            field.fieldOf = owner;
            fields.set(key, field);
            results.declarations.push(field);
        }
        return field;
    };

    // In source order, so an undeclared field's node is its first write.
    for (const write of [...state.fieldWrites].sort((a, b) => a.property.range[0] - b.property.range[0])) {
        const field = fieldFor(write.cls, write.name, write.property)!;
        answers.set(write.id, [feedOf(field, false)]);
        trace("resolve", `this.${write.name} = … -> field at offset ${field.start}`);
    }
    for (const read of state.fieldReads) {
        const field = fieldFor(read.cls, read.use.name);
        if (field) {
            attachUse(field, read.use, read.inReturnStatement, read.fn);
            continue;
        }
        // `this.m` read but not called — a method handed on, as `ref: this.m`
        // or `const cb = this.m`: a use of the method, the way reading a plain
        // function's name is (gap 25).
        const named = state.methodBindings.filter((m) => m.binding.name === read.use.name).map((m) => m.binding);
        const method = methodOfClass(read.cls, named);
        if (method) attachUse(method, read.use, read.inReturnStatement, read.fn);
    }
    // `o.x` on a typed receiver reads the field — or, read without a call, the
    // method, as `this.m` does.
    for (const read of state.memberReads) {
        const cls = classOfExpr(read.object, read.chain, read.thisClass);
        if (cls === undefined) {
            const receiver = foreignOf(read.object, read.chain, read.thisClass);
            if (receiver) {
                results.deferredMemberReads.push({
                    receiver, member: read.name, use: read.use, inReturnStatement: read.inReturnStatement, fn: read.fn,
                });
            }
            continue;
        }
        const field = existingField(cls, read.name);
        if (field) {
            attachUse(field, read.use, read.inReturnStatement, read.fn);
            continue;
        }
        const named = state.methodBindings.filter((m) => m.binding.name === read.name).map((m) => m.binding);
        const method = methodOfClass(cls, named);
        if (method) attachUse(method, read.use, read.inReturnStatement, read.fn);
    }
    // `o.x = v` writes `o`'s field `x`; `o.x[k] = v` and `o.x.p = v` write
    // through it. Neither invents a field, and with none the write keeps the
    // targets it had before.
    // The assignment's value also keeps going where the expression around it
    // goes (gap 5's rule), field or not.
    for (const write of state.memberWrites) {
        const field = (write.left.computed ? undefined : fieldOfExpr(write.left, write.chain, write.thisClass))
            ?? fieldOfExpr(write.left.object, write.chain, write.thisClass);
        const receiver = field ? undefined : foreignOf(write.left.object, write.chain, write.thisClass);
        if (receiver) {
            // Answered in analyse.ts; the placeholder stays until then.
            const plain = objectWritten(write.left, write.chain, write.thisClass);
            state.pendingForeignWrites.push({
                receiver, id: write.id, fallback: write.fallback, fallbackInferred: write.fallbackInferred,
                ...(plain && { plain }),
                ...(!write.left.computed && { member: fieldNameOf(write.left.property) }),
            });
            continue;
        }
        const around = write.fallback.map((t) => feedOf(t, write.fallbackInferred));
        if (field) {
            answers.set(write.id, [feedOf(field, false), ...around]);
            continue;
        }
        const holder = field ? undefined : objectWritten(write.left, write.chain, write.thisClass);
        answers.set(write.id, holder ? [holder, ...around] : around);
    }
    // Writes through a field feed it only when it exists; see FieldThroughWrite.
    for (const write of state.fieldThroughWrites) {
        const field = fieldFor(write.cls, write.name);
        const around = write.fallback.map((t) => feedOf(t, write.fallbackInferred));
        answers.set(write.id, !field ? around : write.keepFallback ? [feedOf(field, false), ...around] : [feedOf(field, false)]);
    }
    return answers;
}

export function resolveSite(site: CallSite): MethodAnswer {
    site.resolved ??= site.receiver
        ? resolveMethod(site)
        : { callee: lookup(site.name, site.chain), external: false };
    return site.resolved;
}

/**
 * A call that reaches no function or method of its own — `h.fn(x)`, `f(v)`
 * with `f` a parameter, `this.handler(v)`, `handlers[k](x)` — goes through a
 * value: what holds it, and at which properties of that. Undefined for a call
 * that isn't one: a built-in method (`xs.push(x)`), a global, a class, or a
 * callee that is itself a call (`make()(x)`).
 */
export function valueCalleeOf(site: CallSite): { holder: Binding; path: string[]; open?: true } | undefined {
    if (!site.callee) return undefined;
    let node: TSESTree.Node = site.callee;
    const keys: (string | undefined)[] = [];   // outermost first
    while (node.type === "MemberExpression" || node.type === "TSNonNullExpression" || node.type === "ChainExpression") {
        if (node.type !== "MemberExpression") { node = node.expression; continue; }
        keys.unshift(node.computed
            ? (node.property.type === "Literal" && typeof node.property.value === "string" ? node.property.value : undefined)
            : fieldNameOf(node.property));
        node = node.object;
    }
    const last = keys[keys.length - 1];
    if (keys.length > 0 && last !== undefined && BUILTIN_METHODS.has(last)) return undefined;
    // Known keys only: past a computed one, any function under the rest.
    const known = (from: (string | undefined)[]): { path: string[]; open?: true } => {
        const i = from.indexOf(undefined);
        return i < 0 ? { path: from as string[] } : { path: from.slice(0, i) as string[], open: true };
    };
    if (node.type === "ThisExpression") {
        const first = keys.shift();
        if (first === undefined || site.thisClass === null) return undefined;
        const field = existingField(site.thisClass, first);
        return field ? { holder: field, ...known(keys) } : undefined;
    }
    if (node.type !== "Identifier") return undefined;
    if (KNOWN_GLOBALS.has(node.name)) return undefined;
    const holder = lookup(node.name, site.chain);
    if (!holder || holder.kind === "class" || holder.kind === "type") return undefined;
    // `f(x)` with f a function is an ordinary call.
    if (holder.kind === "function" && keys.length === 0) return undefined;
    // `o.cb(x)` with o an instance: the field, when its class has one.
    const cls = keys.length > 0 ? classOfExpr(node, site.chain, site.thisClass) : undefined;
    if (cls !== undefined) {
        const first = keys[0];
        const field = first === undefined ? undefined : existingField(cls, first);
        return field ? { holder: field, ...known(keys.slice(1)) } : undefined;
    }
    return { holder, ...known(keys) };
}

/**
 * `xs.push(v)`, `o.cache.set(k, v)`, `S.add(v)`: v joins the receiver's
 * elements, stored under `[]` in whatever holds them: a field of a class we
 * know, or a local, parameter or imported object. None for anything else.
 */
export function elementStore(receiver: TSESTree.Node, chain: Scope[], thisCls: number | null, method: string): Feed[] {
    // `push` is an array's; `add` and `set` are a Set's or Map's only when we
    // know that is what the receiver holds — `router.add(…)` is a guess.
    const collection = (b: Binding | undefined) => b?.typeName !== undefined && COLLECTIONS.has(b.typeName);
    const field = fieldOfExpr(receiver, chain, thisCls);
    if (field) return [{ ...feedOf(field, method !== "push" && method !== "unshift" && !collection(field)), shape: "contained", into: ELEMENT_KEY }];
    if (receiver.type !== "Identifier" && receiver.type !== "MemberExpression" && receiver.type !== "TSNonNullExpression") return [];
    const left = { type: "MemberExpression", object: receiver, property: { type: "Identifier", name: ELEMENT_KEY }, computed: false, optional: false } as unknown as TSESTree.MemberExpression;
    const plain = objectWritten(left, chain, thisCls);
    if (!plain) return [];
    const holder = receiver.type === "Identifier" ? lookup(receiver.name, chain) : undefined;
    if (method !== "push" && method !== "unshift" && !collection(holder)) plain.inferred = true;
    return [plain];
}

const ELEMENT_KEY = "[]";
const COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet", "Array"]);
