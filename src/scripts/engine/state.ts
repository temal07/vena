/**
 * Everything the walker remembers while it walks one file, and the shapes of
 * the work it leaves pending until the file is done.
 */
import type { Binding, ForeignReceiver, FunctionType, ParamSlot, Scope, Use } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { dirname, resolve } from "path";
import type { TraceEvent } from "./trace-hook";


/**
 * Turns a module specifier as written into something `resolveImport` can look
 * up: an absolute path when it points inside the project, the raw string when
 * it names a package.
 *
 * The dot test used to be inline and used to be the whole theory of what an
 * in-project import looks like — which is true right up until a project gives
 * itself a specifier vocabulary of its own. `baseUrl` and `paths` in tsconfig
 * do exactly that, and `"@/core/thing"` is then indistinguishable from
 * `"react"` to a resolver that only knows about dots: bare specifier, must be a
 * package, skip. On a monorepo that was a third of all in-project imports (gap
 * 22), and every one of them took a whole subtree of the project out of reach.
 *
 * Kept as a replaceable function rather than a fixed rule because the alias map
 * comes from a file on disk, which is `analyse`'s business, not the walker's.
 */
export type SpecifierResolver = (raw: string, importerFile: string) => string;

/**
 * The resolver used when nobody supplies one: relative specifiers only, which
 * is what the engine has always done. Tests that call `collectVariables`
 * directly get this, and so does any caller that has no tsconfig to offer.
 */
export const relativeSpecifierResolver: SpecifierResolver = (raw, importerFile) =>
    raw.startsWith(".") ? resolve(dirname(importerFile), raw) : raw;

/**
 * Everything the walker remembers while it walks one file. One object rather
 * than loose module variables so the walker can be split across files: a
 * module can't assign another module's `let`, but it can set a field.
 * Reset at the start of each file by collectVariables.
 */
export type EngineState = {
    /** The file being walked. */
    currentFile: string;
    currentResolveSpecifier: SpecifierResolver;
    /**
     * Any identifier reached from here on flows into these, until the setter puts it
     * back. `const a = z` opens [a], so `z` feeds `a`; `console.log(z)` opens nothing,
     * so no edge. Nests — `const a = f(z)` opens [a], then [p] for the argument, so
     * `z` feeds `p` and `f` feeds `a`. Every setter must restore (see gap 5).
     *
     * A list because `const { a, b } = foo()` feeds two. The Identifier branch copies
     * out of it rather than keeping the Binding — why gap 16 patches feeds by value.
     */
    currentFeedTargets: Binding[];
    /**
     * Qualifies `currentFeedTargets`: true when we reached them by passing through a
     * call whose callee never resolved, so the flow is assumed rather than proven
     * (gap 18). Travels with the targets — every save/restore of one must save and
     * restore the other, or an edge gets labelled by whatever the last unrelated
     * call happened to leave behind.
     */
    currentFeedsInferred: boolean;
    // Define the function the walker is currently in.
    currentFunction: Binding | null;
    // Define whether we're in a ReturnStatement or not.
    inReturnStatement: boolean;
    pendingUses: PendingUse[];
    pendingCalls: PendingCall[];
    pendingCallees: PendingCallee[];
    pendingTargets: PendingTarget[];
    /**
     * Class bookkeeping for gap 1. `classStack` holds the classes being walked, so a
     * method knows which one it belongs to. `thisClass` is what `this` refers to
     * right now: the class inside its body and methods, kept by arrows, and cleared
     * by any other function, which gets a `this` of its own.
     */
    classStack: number[];
    thisClass: number | null;
    savedThisClasses: (number | null)[];
    /** Set by MethodDefinition just before walking the method's function. */
    nextFunctionIsMethod: boolean;
    /**
     * Every method in the file, with the scope its class was declared in. Methods
     * are kept out of the lexical scopes: nothing refers to one by bare name —
     * `score` alone is never `this.score` — so in a scope they could only ever be
     * found by mistake (gap 1). Only `o.m()` reads them, through `methodsNamed`.
     */
    methodBindings: { binding: Binding; scope: Scope }[];
    /** The superclass a class names in `extends`, when that is a plain name, and
     *  the scopes visible where it was written — what `this.m()` follows when the
     *  class doesn't declare `m` itself. Keyed like `classStack`. */
    classSupers: Map<number, { name: string; chain: Scope[]; }>;
    /**
     * Gap 20: instance fields. A field is one node per class and name, and exists
     * only once something declares or writes it — a class property, a parameter
     * property, or `this.x =`. A read alone never makes one: `this.render` with no
     * write is a method or getter, or comes from a class in another file, and
     * guessing would invent a node.
     *
     * Which class a `this.x` belongs to waits for the walk to finish, like every
     * other name (gap 8): a subclass can read a field its superclass declares
     * further down the file.
     */
    /**
     * `new C(x)` and `super(x)` call C's constructor. The class's own binding
     * carries the constructor's parameters, so `new C(x)` resolves exactly like a
     * plain call `C(x)` — later declarations (gap 19) and imports (gap 16) included.
     * Keyed like `classStack`.
     */
    classBindings: Map<number, Binding>;
    /** Each class's own constructor's parameters, when it declares one. */
    constructorParams: Map<number, { params: Binding[]; slots: ParamSlot[]; }>;
    /** Fields declared outright, keyed `${class}:${name}`. */
    declaredFields: Map<string, Binding>;
    /** Every field name each class declares or writes, keyed by class. */
    fieldNames: Map<number, Set<string>>;
    fieldWrites: FieldWrite[];
    fieldReads: FieldRead[];
    fieldThroughWrites: FieldThroughWrite[];
    memberReads: MemberRead[];
    memberWrites: MemberWrite[];
    /** Gap 20: member writes whose receiver's class is in another file. Their
     *  enclosing targets are expanded once the file's placeholders are answered. */
    pendingForeignWrites: { receiver: ForeignReceiver; member?: string; id: number; fallback: Binding[]; fallbackInferred: boolean; plain?: Feed }[];
    /** Functions declared as a function type — `const h: H = (c) => …`,
     *  `return (c) => …` from a function returning `H` — and that type's name. */
    functionTypeOf: WeakMap<TSESTree.Node, FunctionType>;
    /** The file's outermost scope, where class names and imports live. */
    fileScope: Scope | null;
    /** Every field node of the file, keyed `${class}:${name}` — filled by resolveFields. */
    resolvedFields: Map<string, Binding>;
    /**
     * A shallow copy of the scope stack, shared between every note filed while the
     * stack is unchanged. Deferring every lookup files a note per identifier, and a
     * copy each would be the cost. Same length and same top scope means the same
     * chain: a scope object is pushed once and never re-pushed.
     */
    chainCache: { length: number; top: Scope | undefined; chain: Scope[] } | null;
    /** Counter behind every negative placeholder start in the current file, gap 16
     *  and gap 19 alike. Shared, because both live in the same `use.feeds` and a
     *  collision would rewrite one call's argument onto the other's parameter. */
    placeholderCount: number;
    /** Counter behind slot offsets (see SLOT_BASE in calls.ts). */
    slotCount: number;
    /**
     * The identifier currently being walked as a call's callee, and that call's
     * start offset. The Identifier branch stamps the offset onto the use, which is
     * how an edge out of a function knows which call's result it carries.
     */
    currentCallee: { identifier: TSESTree.Node; call: number } | null;
    /**
     * Tracing hook — null in every normal run, so the whole mechanism costs one
     * null check per event and nothing else. `trace.ts` sets it to watch a walk
     * happen step by step.
     *
     * These events live in here rather than in trace.ts because they describe
     * moments *inside* the walk — which scope was open, what the feed target was
     * — and none of that is visible from outside once `collectVariables` returns.
     */
    onTrace: ((event: TraceEvent) => void) | null;
    traceDepth: number;
    /** Keys of the `const { a, b: c } = …` being walked, by each name's start. */
    declaratorKeys: Map<number, string>;
    /** The nodes being walked, outermost first — what shapeHere reads. */
    ancestors: TSESTree.Node[];
    /** Each inline function's parameters by position, so a call like
     *  `xs.map((x) => …)` can find the `x` its items land in. */
    callbackSlots: WeakMap<TSESTree.Node, ParamSlot[]>;
    /** Array-style calls whose receiver is being walked, innermost last: a
     *  value that lands as that call's receiver also feeds these parameters,
     *  one item at a time. See `itemFeeds` in shapes.ts. */
    itemCalls: { call: TSESTree.Node; targets: Binding[]; whole?: true }[];
};

export const state: EngineState = {
    currentFile: "",
    currentResolveSpecifier: relativeSpecifierResolver,
    currentFeedTargets: [],
    currentFeedsInferred: false,
    currentFunction: null,
    inReturnStatement: false,
    pendingUses: [],
    pendingCalls: [],
    pendingCallees: [],
    pendingTargets: [],
    classStack: [],
    thisClass: null,
    savedThisClasses: [],
    nextFunctionIsMethod: false,
    methodBindings: [],
    classSupers: new Map<number, { name: string; chain: Scope[] }>(),
    classBindings: new Map<number, Binding>(),
    constructorParams: new Map<number, { params: Binding[]; slots: ParamSlot[] }>(),
    declaredFields: new Map<string, Binding>(),
    fieldNames: new Map<number, Set<string>>(),
    fieldWrites: [],
    fieldReads: [],
    fieldThroughWrites: [],
    memberReads: [],
    memberWrites: [],
    pendingForeignWrites: [],
    functionTypeOf: new WeakMap<TSESTree.Node, FunctionType>(),
    fileScope: null,
    resolvedFields: new Map<string, Binding>(),
    chainCache: null,
    placeholderCount: 0,
    slotCount: 0,
    currentCallee: null,
    onTrace: null,
    traceDepth: 0,
    declaratorKeys: new Map<number, string>(),
    ancestors: [],
    callbackSlots: new WeakMap<TSESTree.Node, ParamSlot[]>(),
    itemCalls: [],
};

/**
 * A use that did NOT resolve when the walk reached it, held for a
 * second attempt once the walk is over -- this is what makes forward references 
 * work (E.g. `foo(); function foo() {}`, `const a = b; const b = 2`).
 * 
 * `chain` is a *shallow* copy of the scope stack: the array is snapshotted
 * so the later pushes/pops can't disturb it, but the `Scope` objects inside
 * are the live ones, so their `declarations` keep filling as the walk continues
 * and are complete by retry time. That is the whole trick -- no second walk, 
 * no pre-pass, just a deferred lookup until the scopes it needs are finished
 * 
 * `use` is built at the point of use, so it already carries the `feeds` that
 * `currentFeedTargets` held back then; `inReturn/fn` are captured for the same
 * reason, since both are mutable module state that won't survive.
 * 
 * Think of it as a sticky note of reminder (when a use doesn't
 * get resolved because it's not declared, it's pending to be resolved
 * until the walker rewalks it.)
 */
type PendingUse = {
    use: Use; // Represents the use itself.
    chain: Scope[]; // Represents where the use was standing (in which scope?) when it got a "pending" state.
    inReturnStatement: boolean; // Whether the pending use was in a return statement.
    fn: Binding | null; // Which function the use was in.
}

/**
 * Every call's callee is resolved after the walk, never during it. During the
 * walk a later declaration isn't in scope yet — so a function declared further
 * down got no arguments (gap 19), and an inner function declared further down
 * lost to an outer one it shadows (gap 8). Resolving everything afterwards,
 * through the scopes that were visible at the call, gets both right.
 *
 * One `CallSite` per call, shared by its arguments and its callee use so they
 * all agree on the answer: `resolved` memoises it.
 */
export type Receiver = { kind: "this" } | { kind: "name"; name: string } | { kind: "other"; node: TSESTree.Node };

export type CallSite = {
    /** Start offset of the call expression. */
    start: number;
    name: string;
    chain: Scope[];
    /** Present for `o.m(x)`; absent for a plain `m(x)`. */
    receiver?: Receiver;
    /** The class `this` refers to at the call, if any. */
    thisClass: number | null;
    resolved?: MethodAnswer;
    /** The callee expression, for a call made through a value. */
    callee?: TSESTree.Node;
    line?: number;
    /** Nothing takes the call's result: `log(x);`, `await send(x);`. */
    discarded?: true;
    /** What takes the result takes only part of it: `const { a } = f(x)`,
     *  `f(x).a`, `[b] = f(x)`. */
    partial?: true;
};

/**
 * What a call resolved to. With no callee, `external` says the call is the
 * environment's or another package's, and `unresolved` says it is definitely
 * ours and missed. Neither set leaves it to the method name, so `xs.map()` on
 * an unknown receiver still counts as a built-in.
 */
export type MethodAnswer = {
    callee?: Binding;
    external: boolean;
    unresolved?: boolean;
    /** Gap 25: `C.m()` with `C` imported from this project. The method is in
     *  another file, so it is left to analyse.ts, through this import. */
    importReceiver?: Binding;
    /** Gap 20: `o.m()` with `o`'s class in another file, reached this way. */
    foreignReceiver?: ForeignReceiver;
    /** With a receiver typed by an interface of this file: the method the
     *  call reached before interfaces resolved — one of that name in scope. */
    fallbackCallee?: Binding;
};

/**
 * One argument of a call. It was stamped with a placeholder feed whose start is
 * `id` (negative, like gap 16's), rewritten once the call is resolved.
 *
 * `fallback` is what the argument would have fed had nobody deferred anything:
 * the enclosing targets, which gap 18 passes through as inferred. A callee that
 * doesn't resolve, or has no parameter at this position, falls back to exactly
 * that — so deferring changes nothing for a call that was never going to resolve.
 */
type PendingCall = {
    site: CallSite;
    argIndex: number;
    id: number;
    fallback: Binding[];
    /** Gap 20: for `this.x.push(arg)`, a write through field `x` — where the
     *  argument goes when the call reaches no parameter. */
    storeTarget?: Binding;
    /** `xs.push(arg)`, `m.set(k, arg)` on anything but `this.x`: the
     *  receiver, whose elements the argument joins (see elementStore). */
    storeOn?: TSESTree.Node;
    /** `m.set(arg, v)`'s key: with no method of ours, it goes nowhere. */
    storesNothing?: true;
    /** Gap 26: this is one property of an object-literal argument. */
    key?: string;
};

/** The method name in `o.m(x)`, resolved with its call rather than as a name. */
type PendingCallee = { site: CallSite; use: Use; inReturnStatement: boolean; fn: Binding | null };

/**
 * The write target of `x = …`, resolved after the walk for the same reason as a
 * callee: the use of `x` is, so the write has to be too, or a later inner
 * `var x` would get the use and an outer `x` the value (gap 8).
 */
type PendingTarget = { name: string; chain: Scope[]; id: number; fallback: Binding[]; fallbackInferred: boolean };
/** `this.x = …` — the write's placeholder id, rewritten to the field. */
type FieldWrite = { cls: number; name: string; property: TSESTree.Node; id: number };
/** A read of `this.x`, attached to the field once it is known. */
type FieldRead = { cls: number; use: Use; inReturnStatement: boolean; fn: Binding | null };
/**
 * A write *through* `this.x` — `this.x.push(v)`, `this.x[k] = v`,
 * `(this.x ??= {})[k] = v` — changes what the field holds, so `v` feeds the
 * field. Unlike `this.x = v` it never declares one: `this.x` may be a getter,
 * or a field of a class in another file. With no field, the placeholder falls
 * back to the enclosing targets, as the write did before.
 */
type FieldThroughWrite = {
    cls: number; name: string; id: number; fallback: Binding[]; fallbackInferred: boolean;
    /** An assignment's value also goes where the expression around it goes
     *  (`const a = (this.x[k] = v)`); a storing call's result does not. */
    keepFallback: boolean;
};
/** `o.x` with `o` not `this` — a field of whichever class `o` turns out to hold. */
type MemberRead = { object: TSESTree.Node; name: string; use: Use; chain: Scope[]; thisClass: number | null; inReturnStatement: boolean; fn: Binding | null };
/** `o.x = v` or `o.x[k] = v` with `o` not `this`: the target waits for `o`'s class. */
type MemberWrite = { left: TSESTree.MemberExpression; chain: Scope[]; thisClass: number | null; id: number; fallback: Binding[]; fallbackInferred: boolean };

export type Feed = NonNullable<Use["feeds"]>[number];
