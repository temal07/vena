/**
 * types.ts — the data model shared by every script in this folder.
 *
 * `engine.ts` produces these shapes while walking a single file's AST;
 * `flow.ts` (and `debug.ts`) consume them across every file in a project
 * to build the final dependency graph.
 */
import type { TSESTree } from "@typescript-eslint/typescript-estree";

/**
 * The category of a `Binding`. Roughly "what kind of thing was declared":
 *
 * - `"function"`  — function declarations, function expressions, arrow
 *                   functions (including `const foo = () => {}`, which is
 *                   classified as a function, not a variable).
 * - `"param"`     — a function parameter (or a leaf name inside a
 *                   destructured/defaulted/rest parameter).
 * - `"class"`     — a `class` declaration's name.
 * - `"variable"`  — a `var`/`let`/`const` binding whose initializer is not
 *                   a function.
 * - `"type"`      — a TS `type`, `interface`, or `enum` declaration.
 * - `"conditional"` — reserved; not currently produced anywhere in engine.ts.
 * - `"catch"`     — a `catch (err)` parameter.
 * - `"import"`    — a local name bound by an `import` specifier. flow.ts
 *                   later resolves these to the real declaration in the
 *                   imported file and merges the uses onto it, so "import"
 *                   bindings never make it into the final graph themselves. * - `"field"`     — an instance field of a class: `this.x`, keyed by class and
 *                   name (gap 20). Declared by a class property (`x = 1`), a
 *                   parameter property (`constructor(private x)`), or the
 *                   first `this.x =` write when neither exists.
 */
/** A call made through a value; see `Results.valueCalls`. */
export type ValueCall = {
    file: string;
    /** Start offset of the call. */
    call: number;
    /** What holds the function: this declaration, at these properties of it
     *  (`h.fn` is h at `fn`). A computed key ends the path. */
    holder: Binding;
    path: string[];
    /** A computed key followed the path (`handlers[k](x)`): any property there. */
    open?: true;
    /** Where each argument went meanwhile: a slot node per argument. */
    args: { argIndex: number; key?: string; slot: Binding }[];
    /** `o.m(x)`'s result, held by a slot node of its own until then. */
    result?: Binding;
};

/** One way a `return` hands a value back; see `Binding.returns`. */
export type ReturnWay = { into?: string; from?: string; computed?: true };

export type Kind = "function" |
    "param" |
    "class" |
    "variable" |
    "type" |
    "conditional" |
    "catch" |
    "import" |
    "field" |
    /** Engine and analyse only, gone from the finished graph: one argument
     *  (or the result) of a call made through a value (`h.fn(x)`, `f(v)` with
     *  `f` a parameter), until the functions that value can hold are found. */
    "slot" |
    /** A call we can't see into (a package's, an unresolved one) whose
     *  result goes nowhere: where the values passed to it end. */
    "call" |
    /** A runtime global holding data (`process`, `window`, `localStorage`):
     *  one node for the whole project, with no file or line of its own. */
    "global"
;

/**
 * A single declaration site — a name introduced into scope somewhere in
 * the source — together with every reference (`uses`) to it that the walk
 * found.
 *
 * `file` + `start` together are a stable, unique identity for a
 * declaration (see `nodeId` in flow.ts), since a byte offset is unique
 * within a file.
 */
/**
 * Gap 26: one declared parameter position. `names` is every name it binds —
 * one for `x`, several for `{ a, b }` or `[a, b]`. For an object pattern,
 * `keys` says which property feeds which names and `restKey` is a `...rest`
 * inside it; `rest` marks a trailing `...args`, which takes every argument
 * from its position on.
 */
/**
 * What arrives at a target, not only that something does. Absent or `same`:
 * the value itself. `part`: one property or element of it (`share.id`).
 * `contained`: it, inside an object or array (`{ body: data }`). `result`: the
 * result of calling it (`make()`). `computed`: something new computed from it
 * (`title.trim()`, `a + 1`, a template string). Listed from weakest to
 * strongest; nested changes keep the strongest.
 */
export type FlowShape = "same" | "part" | "contained" | "result" | "computed";

/** A function type as declared: an alias's name (`H`), or the type written
 *  out (`(c: Ctx) => R`). See `functionTypeOf` in engine/state.ts. */
export type FunctionType = string | TSESTree.TSFunctionType;

export type ParamSlot = {
    names: Binding[];
    keys?: Record<string, Binding[]>;
    restKey?: Binding;
    rest?: boolean;
};

export interface Binding {
    /** For `kind: "import"` only: the module specifier the import came from
     *  (e.g. `"./engine"` or `"acorn"`), rewritten to an absolute path for
     *  relative imports so it can be looked up in the project's per-file
     *  results — see the ImportDeclaration handling in engine.ts. */
    source?: string;
    /** For `kind: "import"` only: the name as the *source module* knows it,
     *  which is not always the local name. `import { a as b }` binds `b` here
     *  but must be looked up as `a` in the module it came from, and before this
     *  existed the linker searched the source file for `b` and found nothing —
     *  so every renaming import silently failed to link. `"default"` for
     *  `import x from`, `"*"` for `import * as ns from`. */
    imported?: string;
    /** For `kind: "import"` only: this specifier is `import type` / `{ type X }`.
     *  Type-only imports carry no value at runtime, so they can never produce a
     *  data-flow edge; flagged rather than dropped so the import statistics can
     *  exclude them and report a linkage rate over the specifiers that could
     *  actually have linked. */
    typeOnly?: boolean;
    /** The identifier's text, e.g. `"foo"`. */
    name: string;
    /** 1-based source line of the declaration (from `loc`, not `range`). */
    line: number;
    /** For a function (or a variable naming one, `const f = () => …`): the
     *  last line of its body, so tool 2 can say which function a line is in. */
    endLine?: number;
    /** The `var` / `let` / `const` keyword for variable declarations;
     *  `""` or `"N/A"` for kinds where a declaration keyword doesn't apply
     *  (params, functions, classes, types, catch params). */
    varType: string;
    /** Absolute path of the file this declaration lives in. */
    file: string;
    kind: Kind;
    /** For `kind: "function"` only: this function's declared parameters,
     *  in positional order, so call arguments can be matched to them by
     *  index (see the CallExpression handling in engine.ts). Populated for
     *  both named functions and anonymous functions assigned to a variable
     *  (`const foo = () => {}`). */
    params?: Binding[];
    /** For functions: the parameters by *position* (gap 26). `params` is
     *  every name, flat, which is what a destructured parameter broke:
     *  arguments were matched to names by index. */
    slots?: ParamSlot[];
    /** On a parameter only: it is `...rest`, so every argument from its
     *  position on lands in it (gap 25). */
    rest?: boolean;
    /** Gap 20: the class this declaration holds, by name, when the code says:
     *  `= new C()`, or an annotation naming one (`x: C`, `x: C | undefined`).
     *  On a getter, its return type's. Resolved to a class only when used as a
     *  receiver — the name may be an interface or alias, which names none. */
    typeName?: string;
    /** A `get x()`: reading `o.x` is a call of it (see functionValues). */
    getter?: true;
    /** For `kind: "type"`, a function type (`type H = (c: Ctx) => …`): the
     *  class each of its parameters names, by position, as `typeName` would. */
    fnParamTypes?: (string | undefined)[];
    /** A parameter with no annotation of its own, in a function declared as a
     *  function type (`const h: H = (c) => …`): its type is that type's
     *  parameter at `index`. */
    contextType?: { alias: string; index: number };
    /** For `kind: "class"` only: the name its `extends` gives, when that is a
     *  plain name — followed across files for inherited members (gap 20). */
    superName?: string;
    /** A class: the types it names in `implements`. An interface: the ones it
     *  `extends`. A call on a value of such a type can reach this class's
     *  method (see analyse's implementers). */
    typeParents?: string[];
    /** For methods only: the class the method belongs to, as the start offset
     *  of the class's name (or of the class itself when it has none), in the
     *  same file. A method's name lives in the scope around its class, so this
     *  is what keeps a bare `score()` from resolving to it and lets `this.m()`
     *  pick the enclosing class's `m` (gap 1). */
    methodOf?: number;
    /** For `kind: "field"` only: the class the field belongs to, keyed like
     *  `methodOf`. Fields stay out of every lexical scope — a bare `x` is never
     *  `this.x` — so only a `this.x` inside that class or a subclass finds one. */
    fieldOf?: number;
    /** Never on a declaration. Set only on the per-call copy of a parameter
     *  that engine.ts uses as a feed target while walking that call's
     *  arguments: the call's start offset, carried into every feed stamped
     *  against it. See `Use.call`. */
    call?: number;
    /** For `kind: "function"` only: every declaration a `return` in this
     *  function reads. `direct` when the name itself is returned (`return v`);
     *  `calls` with the start offset of each call it is the callee of
     *  (`return f(x)` returns that call's result, not `f`). query.ts needs the
     *  difference to keep a value inside the call it belongs to. */
    returns?: {
        name: string, file: string, start: number, direct?: boolean, calls?: number[],
        /** How the returns hand it back, one entry per distinct way: under
         *  which property of the result (`into`, a path as `intoPath` is),
         *  which property of it (`from`, a path as `fromPath` is), and whether
         *  something computed from it is what goes back (`computed`: `return
         *  f(x)`, `return { n: x.a + 1 }`). Absent: an older graph, or only
         *  as a whole. */
        ways?: ReturnWay[],
        /** Each `return` that hands it back: its line, and the conditions it
         *  runs under (see `Use.when`) — ranges in the engine, text in the graph. */
        at?: { line: number; when?: Guard[] | string[] }[],
    }[];
    /** 0-based byte offset of the declaration's identifier (from `range`).
     *  Combined with `file`, this is the declaration's stable node id. */
    start: number;
    /** Always `"declaration"` for entries in `Results.declarations` —
     *  distinguishes a `Binding` from the `Use` entries nested under it. */
    role: "declaration" | "use";
    /** Every reference to this binding found during the walk. */
    uses: Use[];
}

/**
 * A single reference to a `Binding` — an `Identifier` node whose name
 * resolved to a declaration already on the scope stack.
 */
export interface Use {
    /** Engine only, removed when the use is attached: inside a `return`, how
     *  the result holds this value (see `Binding.returns`). */
    returnWay?: ReturnWay;
    /** Engine only, removed when the use is attached: inside a `return`, a
     *  check on what is returned (`return x && y` for x), not handed back. */
    returnGuard?: boolean;
    name: string;
    file: string;
    line: number;
    /** 0-based byte offset of this reference (its own position, not the
     *  declaration's). */
    start: number;
    /** Set when this use occurs somewhere a value flows onward from —  a
     *  variable initializer or a call argument. Each entry is the `{file,
     *  start}` identity of a declaration the value flows *into* (the
     *  declared variable, or the matching function parameter). Absent when
     *  the use isn't inside a flow-carrying position. See the "feeds
     *  mechanism" doc comment at the top of engine.ts.
     *
     *  It's a list because one use can feed several declarations at once:
     *  `const { a, b } = foo()` reads `foo` a single time, and that value
     *  flows into both `a` and `b`. Recording it as one use with two targets
     *  keeps `uses` an honest count of source occurrences — the alternative,
     *  one duplicated use per target, is the bug fixed in gap 6.
     *
     *  `inferred` marks a feed the walker could not prove — the value passed
     *  through a call whose callee never resolved (`x = y.replace(z)`), so `z`
     *  is *assumed* to reach `x` because unknown calls are treated as
     *  transparent. See gap 18: it recovers real flow through built-ins, but an
     *  opaque callee may ignore its argument entirely (`n = arr.push(y)`), so
     *  these are the one class of edge in the graph that can be wrong. Kept
     *  separable rather than blended in, so the strict subgraph stays provable. */
    feeds?: {
        name: string; file: string; line: number; start: number; inferred?: boolean;
        /** This use is an argument and the target is the parameter it lands
         *  in: the start offset of that call. */
        call?: number;
        /** What arrives at the target; see FlowShape. Absent means `same`. */
        shape?: FlowShape;
        /** `contained` under this property of the target (`{ body: data }`). */
        into?: string;
        /** The pass-through guess for a call made through a value, starting at
         *  this offset: dropped once the functions it calls are found. */
        fallbackOf?: number;
        /** Passed through a call we can't see into only in part (calls.ts
         *  `pieceOf`): `f({ k: fn })`, `const { a } = f(fn)`. What arrives is
         *  then no guess at being the value itself (function-values.ts). */
        piece?: true;
        /** `contained`: every property it is under, outermost first, when
         *  that's more than one (`{ top: { mid: x } }` gives `top.mid`). A
         *  last `*` says a computed key follows: somewhere under the rest. */
        intoPath?: string;
        /** `part`: this property of the source (`share.id`). */
        from?: string;
        /** `part`: every property taken in a row, when that's more than one:
         *  `process.env.ADMIN_EMAILS` has `from` `env` and `fromPath`
         *  `env.ADMIN_EMAILS`. Read as `fromPath ?? from`. Kept apart from
         *  `from`, which traces match against `into` one property at a time. */
        fromPath?: string;
        /** `computed` or `result`: the source range of the expression that
         *  lands — shown in traces as the change itself. */
        change?: [number, number];
    }[];
    /** This use is the callee of a call (`foo` in `foo(x)`, `m` in `o.m(x)`):
     *  the start offset of that call. With `feeds[].call` it identifies one call
     *  site exactly, which line numbers can't when a call spans lines. */
    call?: number;
    /** What the code does with the value here (`.status` read, passed to
     *  `expect`, compared `=== 200`); see `UseHow`. Absent when the walk
     *  can't tell. */
    how?: UseHow;
    /** The conditions this use only runs under, within its function, innermost
     *  first: the enclosing `if`s, ternaries and `&&`s, and the early exits
     *  before it (`if (x) return;` means what follows runs only when `x` is
     *  false). Source ranges here; analyse.ts turns them into text. */
    when?: Guard[];
}

/**
 * How one use is used. Read in two parts, like the code itself:
 *
 *   res.status === 200          chain [".status"]                 role compared, detail "=== 200"
 *   email.trim().toLowerCase()  chain [".trim()", ".toLowerCase()"], then the role of the whole
 *   if (user) …                 no chain                          role checked
 *   expect(res)                 no chain                          role passed, detail "expect"
 *   res.headers = h             no chain                          role changed, detail ".headers"
 *
 * Tool 1 prints it ("uses: .status read · passed to expect"); tool 2 compares
 * chains to find code that already does the same thing to the same data.
 */
export interface UseHow {
    /** Property reads and calls applied to the value right where it's used,
     *  in order: `.status`, `.trim()`, `.split(",")`, `[]` for a computed
     *  key, `()` for calling the value itself, `await`. Arguments are short
     *  source text: literals as written, names, `…` for anything longer. */
    chain?: string[];
    /** What the code does with the result of that chain. */
    role: UseRole;
    /** The specifics, as short source text: the callee it's passed to, the
     *  comparison, the property written, the variable it's stored in. */
    detail?: string;
}

/**
 *   checked    a condition: `if (x)`, `x && …`, `!x`, `x ? … : …`, `typeof x`
 *   compared   `x === 200`, `x < n`, `switch (x)`
 *   computed   arithmetic: `x + 1`, `-x`
 *   defaulted  `x ?? fallback`
 *   passed     an argument: `f(x)`, `new Foo(x)`
 *   stored     a variable's value: `const y = x`, `y = x`
 *   placed     inside an object or array literal: `{ key: x }`, `[x]`
 *   returned   `return x`, `() => x`
 *   thrown     `throw x`
 *   changed    a property of it written: `x.headers = h`, `x.n++`, `delete x.k`
 *   reassigned the variable itself written: `x = …`, `x++`
 *   spread     `...x`
 *   iterated   `for (… of x)`, `for (… in x)`
 *   formatted  inside a template string
 *   rendered   inside JSX: `{x}`, `attr={x}`
 *   key        used as a computed key: `obj[x]`
 *   statement  the whole expression is a statement; its result is dropped
 *   other      anything else
 */
export type UseRole =
    | "checked" | "compared" | "computed" | "defaulted" | "passed" | "stored" | "placed"
    | "returned" | "thrown" | "changed" | "reassigned" | "spread" | "iterated" | "formatted"
    | "rendered" | "key" | "statement" | "other";

/** One condition: the source range of a test, and whether it must be false. */
export type Guard = { range: [number, number]; not?: boolean };

/**
 * One level of lexical scope while walking (global, a function body, or a
 * `{ }` block). `engine.ts` keeps a stack of these so an `Identifier` can
 * be resolved against the innermost scope outward, and so declarations
 * introduced in a scope can be flushed into the file's `Results` once that
 * scope is fully walked (see the pop-phase handling of FunctionDeclaration
 * / FunctionExpression / ArrowFunctionExpression / BlockStatement in
 * engine.ts).
 */
export type Scope = {
    name: string;
    declarations: Binding[];
    /** The `currentFeedTargets` that were active just before entering this
     *  scope, restored when the scope is popped so flow tracking doesn't
     *  leak into or out of the scope it doesn't belong to. */
    savedFeedTargets: Binding[];
    /** The `currentFeedsInferred` flag that travelled with `savedFeedTargets`.
     *  Saved and restored as a pair — the flag qualifies those targets, so
     *  restoring one without the other silently mislabels edges. */
    savedFeedsInferred?: boolean;
    /** Function scopes only: the function type the function says it returns
     *  (`(): H => …`, or written out: `(): ((c: Ctx) => R) => …`), or null
     *  when it says none. Blocks leave it unset. */
    fnReturnType?: FunctionType | null;
    /** The `currentFunction` that was active just before entering this
     *  scope, restored when the scope is popped so flow tracking doesn't
     *  leak into or out of the scope it doesn't belong to. */
    /* 
        Only works for function scopes
    */
    savedFunction: Binding | null;
    /** Function scopes only: whether the walk was inside a `return` just
     *  before entering. A function's own body isn't part of the return
     *  around it (`return function inner() { … }`), so this is cleared on
     *  entry and restored when the scope is popped. */
    savedInReturn?: boolean;
    /** Function scopes only: the class `this` referred to before entering. */
    savedThisClass?: number | null;
}

/**
 * One `export ... from` statement — a name this module publishes that it does
 * not declare (gap 21).
 *
 * `export { x } from "./y"` reads like `import { x } from "./y"` followed by
 * `export { x }`, but it is not: it creates **no local binding at all**. The
 * name is a forwarding address, and referencing it inside the re-exporting
 * module is a ReferenceError. That is why the linker's "find a declaration
 * called `x` in the source file" step could never work through a barrel — the
 * language guarantees there is nothing there to find. The chain has to be
 * recorded here so `analyse` can walk to the module that really declares it.
 */
/**
 * Gap 20: a receiver whose class is in another file. `typeImport`: the code
 * annotates with an imported class (`share: Share`) — the value is an instance
 * of what `imp` links to. `valueImport`: the receiver is the imported value
 * itself (`env`), whose own declaration says what it holds. `path` is the
 * fields or getters read after it (`c.r` is `Ctx`'s import, path `["r"]`).
 */
export type ForeignReceiver = {
    kind: "typeImport" | "valueImport" | "aliasParam";
    imp: Binding;
    path: string[];
    /** `aliasParam`: a parameter typed by the imported function type `imp` —
     *  which of that type's parameters it is. */
    index?: number;
};

export interface ReExport {
    /** The name this module publishes. `undefined` for a bare `export * from`,
     *  which republishes the source's names unchanged and so names nothing. */
    exported?: string;
    /** The name to ask the source module for. Note the direction: on a
     *  re-export specifier the parser's `local` is the name in the *source*
     *  file and `exported` is what this file publishes — the opposite way round
     *  from an import specifier, where `local` is the name in the importing
     *  file. `undefined` for `export * from`. */
    local?: string;
    /** The module specifier, rewritten to an absolute path when it points
     *  inside the project — same treatment, and same resolver, as an import's
     *  `source`. */
    source: string;
    /** `export * from "./y"`. Resolution through one of these is a search
     *  rather than a lookup: the star names nothing, so a name that isn't found
     *  locally has to be tried against every star source in turn. */
    star?: boolean;
    /** For `export * as ns from "./y"` — the namespace this file publishes.
     *  Recorded so it is not mistaken for a bare star: a namespace re-export
     *  does *not* republish the source's names at the top level, so searching
     *  through it for an arbitrary name would invent a link that isn't there. */
    namespace?: string;
    /** `export type { X } from` — no value crosses, same reasoning as
     *  `Binding.typeOnly`. */
    typeOnly?: boolean;
}

/** The output of walking one file: every declaration found in it, each
 *  with its uses already attached. Produced by `collectVariables`. */
export interface Results {
    declarations: Binding[];
    /** Every name this module publishes from its own declarations, mapped to
     *  the local name that backs it — `export { beta as b }` records `b -> beta`,
     *  and the common `export const alpha` records `alpha -> alpha`. `default`
     *  is a key like any other, pointing at whatever `export default` named.
     *
     *  Needed because "is this name exported?" and "is this name declared?" are
     *  different questions, and only the first one is the right one to ask when
     *  following a chain into a module. The linker still falls back to matching
     *  any declaration by name, so this table only ever adds links. */
    exports: Map<string, string>;
    /** Every `export ... from` in the file, in source order — the forwarding
     *  table a barrel file consists of. Empty for the overwhelming majority of
     *  files, which declare what they export. */
    reExports: ReExport[];
    /** How the walk's identifier lookups ended up. Kept per file so the
     *  resolution rate is a number the tests and `analyse` can read directly,
     *  rather than something only reconstructable through the trace hook.
     *
     *  The `external` bucket is the point: a use of `console` is not a failure
     *  of this engine, it's a name that was never going to be in the source.
     *  Counting it as unresolved put a permanent floor under the rate and hid
     *  real regressions behind it. */
    lookups: {
        /** Matched a declaration — immediately, or on the deferred retry. */
        resolved: number;
        /** Matched nothing, and the name isn't a known global: a genuine miss. */
        unresolved: number;
        /** Matched nothing because it names a runtime global or built-in
         *  method (`console`, `Bun`, `push`) that this project never declares. */
        external: number;
    };
    /** Uses of the runtime globals that hold data (`DATA_GLOBALS`), by name.
     *  analyse merges every file's into one `global` node per name, so
     *  `process.env.X` read in two files is the same data. */
    globals: Map<string, Binding>;
    /**
     * Call sites whose callee (e.g. greet(name)) was an import, so the 
     * params to feed weren't knowable during walk-time. Resolved in step 2
     * of analyse.ts, once the import's been linked to the file that actually 
     * declares the function.
     *
     * `fallback` is where the argument goes if that never happens — a package
     * import, or no parameter at `argIndex`: gap 18's pass-through to the
     * enclosing targets, already expanded within the file and all inferred.
     */
    deferredCallFeeds: {
        callee: Binding; argIndex: number; id: number; fallback: NonNullable<Use["feeds"]>;
        /** Gap 25: set for `C.m(x)` with `C` imported. `callee` is then the
         *  import of the class, and the parameter is `m`'s, found once the
         *  import links to the class. Absent for a plain imported call. */
        member?: string;
        /** Gap 20: `o.m(x)` with `o`'s class reached through this foreign receiver. */
        receiver?: ForeignReceiver;
        /** `o.m(x)` with `o` typed by an interface of this file: the one method
         *  of that name in scope, used when no class implements the type. */
        fallbackCallee?: Binding;
        /** Gap 26: the property of an object-literal argument this is. */
        key?: string;
    }[];
    /**
     * Gap 25: the method name in `C.m(x)` with `C` an imported class. It is a
     * use of `m` — which carries the call's result to wherever the call goes —
     * but `m` lives in the class's file, so analyse.ts attaches it once the
     * import links. `receiver` is the import of the class.
     */
    deferredMethodUses: {
        receiver: Binding; member: string; use: Use; inReturnStatement: boolean; fn: Binding | null;
        /** Gap 20: set when the receiver's class is reached through a foreign
         *  receiver rather than being the imported class itself. */
        receiverRef?: ForeignReceiver;
        /** See `deferredCallFeeds.fallbackCallee`. */
        fallbackCallee?: Binding;
    }[];
    /** Gap 20: `o.x` read with `o`'s class in another file. */
    deferredMemberReads: { receiver: ForeignReceiver; member: string; use: Use; inReturnStatement: boolean; fn: Binding | null }[];
    /**
     * Gap 20: `o.x = v` (or `o[k] = v` through a field) with `o`'s class in
     * another file. `id` is the placeholder `v` was stamped with; `member` is
     * absent for an indexed write. `around` is where the assignment's value
     * goes besides — the enclosing targets, already expanded within the file.
     */
    /** Calls made through a value: `h.fn(x)`, `f(v)` with `f` a parameter,
     *  `this.handler(v)`. Which functions they reach is found once the whole
     *  graph exists (see functionValues in analyse). */
    valueCalls: ValueCall[];
    deferredMemberWrites: {
        receiver: ForeignReceiver; member?: string; file: string; id: number; around: NonNullable<Use["feeds"]>;
        /** `o.k = v` read as a plain object's (see objectWritten): used when
         *  `o`'s type turns out to be no class, e.g. an imported object type. */
        plain?: NonNullable<Use["feeds"]>[number];
    }[];
    /** Gap 20: the file's top-level names — classes, imports, variables — so
     *  a type name read in this file can be found from another. */
    topLevel: Map<string, Binding>;
}

/**
 * The serialized graph — flow.ts's final output, written to `graph.json`
 * and served to the viewer. Distinct from the shapes above: those describe
 * the in-memory analysis, these describe the on-disk artifact that
 * consumers (the viewer, query.ts, external tooling) read back.
 */

/** A declaration promoted to a graph vertex, with a stable id attached.
 *  Imports and `role: "use"` entries never become nodes — flow.ts resolves
 *  imports onto their real declaration first. */
export type GraphNode = Binding & {
    /** `${file}:${start}` — unique, since a byte offset is unique per file. */
    id: string;
};

/** One use site that contributed to an edge, kept so the viewer can show
 *  the actual source line when an edge is clicked. */
export type Occurrence = {
    file: string;
    line: number;
    /** The trimmed source line at `file:line`. */
    code: string;
    /** The use is an argument at the call starting at this offset in `file`,
     *  and the edge carries it into that call's parameter. */
    argOf?: number;
    /** The use is the callee of the call starting at this offset in `file`, and
     *  the edge carries that call's result out. query.ts pairs the two, so a
     *  value that went in through one call comes back out only through it. */
    resultOf?: number;
    /** What arrives at the target from this use; absent means `same`. */
    shape?: FlowShape;
    /** The value lands under this property of the target. */
    into?: string;
    /** Every property it lands under, when more than one; see `Use.feeds`. */
    intoPath?: string;
    /** Analyse only; see `Use.feeds`. */
    fallbackOf?: number;
    /** Analyse only; see `Use.feeds`. */
    piece?: true;
    /** The target receives this property of the source. */
    from?: string;
    /** Every property it receives, when more than one; see `Use.feeds`. */
    fromPath?: string;
    /** The expression that computes what arrives, as source text. */
    change?: string;
    /** The conditions this flow happens under, innermost first, as source
     *  text; a condition that must be false starts with `not `. */
    when?: string[];
};

/** A data-flow edge: some use of `source` fed `target` (a variable
 *  initializer or a call argument matched to a parameter). Deduped by
 *  (source, target); every contributing use site lands in `occurrences`. */
export type GraphEdge = {
    /** The `GraphNode.id` of the declaration being used. */
    source: string;
    /** The `GraphNode.id` of the declaration the value flows into. */
    target: string;
    occurrences: Occurrence[];
    /** Set only when *every* use behind this edge was an inferred feed — the
     *  value passed through an unresolved callee. Absent means the edge is
     *  backed by at least one proven flow. See gap 18. */
    inferred?: boolean;
    /** What arrives at the target, when every occurrence agrees and it isn't
     *  the value itself. Mixed edges leave it to their occurrences. */
    shape?: FlowShape;
};

export type Graph = {
    /** Absolute path of the analyzed directory, for rendering paths relative to it. */
    root: string;
    nodes: GraphNode[];
    edges: GraphEdge[];
    /** Every import that reached a declaration in the project: the name as
     *  the importing file knows it, and the node it means. Imports aren't
     *  nodes, so this is how `attachments.ts:env` finds `server/env.ts`. */
    imports?: GraphImport[];
};

/** `import env from "./env"` in one file: `env` there is `target`. */
export type GraphImport = { file: string; line: number; name: string; target: string };
