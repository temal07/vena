/**
 * collectVariables: walk one parsed file and return its Results. The
 * engine's entry point.
 */
import { DATA_GLOBALS, KNOWN_GLOBALS } from "../globals";
import type { Binding, Results, Scope } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { resolvePendingCalls } from "./calls";
import { inheritConstructors, resolveFields } from "./classes";
import { lookup } from "./scope";
import { relativeSpecifierResolver, type SpecifierResolver, state } from "./state";
import { trace } from "./trace-hook";
import { attachUse } from "./uses";
import { walkVariables } from "./walk";


/** This file's stand-in for a data global; analyse merges them by name. */
function globalBinding(results: Results, name: string): Binding {
    let binding = results.globals.get(name);
    if (!binding) {
        binding = { name, line: 0, start: -1, file: state.currentFile, varType: "N/A", kind: "global", role: "declaration", uses: [] };
        results.globals.set(name, binding);
    }
    return binding;
}

export function collectVariables(
    node: TSESTree.Node,
    file: string,
    resolveSpecifier: SpecifierResolver = relativeSpecifierResolver,
): Results {
    state.currentFile = file;
    state.currentResolveSpecifier = resolveSpecifier;
    // reset so that the pending uses from one file does not
    // leak into another file.
    state.pendingUses = [];
    state.pendingCalls = [];
    state.pendingCallees = [];
    state.pendingTargets = [];
    state.placeholderCount = 0;
    state.slotCount = 0;
    state.currentCallee = null;
    state.classStack = [];
    state.thisClass = null;
    state.savedThisClasses = [];
    state.nextFunctionIsMethod = false;
    state.methodBindings = [];
    state.classSupers = new Map();
    state.classBindings = new Map();
    state.constructorParams = new Map();
    state.declaredFields = new Map();
    state.fieldNames = new Map();
    state.fieldWrites = [];
    state.fieldReads = [];
    state.fieldThroughWrites = [];
    state.ancestors = [];
    state.itemCalls = [];
    state.memberReads = [];
    state.memberWrites = [];
    state.pendingForeignWrites = [];
    state.functionTypeOf = new WeakMap();
    state.resolvedFields = new Map();
    state.chainCache = null;
    // Same reasoning for the walk state. A balanced walk leaves all of it at its
    // initial value anyway; resetting means a file that threw mid-walk can't
    // hand its leftover feed target to the next one.
    state.currentFeedTargets = [];
    state.currentFeedsInferred = false;
    state.currentFunction = null;
    state.inReturnStatement = false;
    state.declaratorKeys = new Map();
    const results: Results = { 
        declarations: [], 
        lookups: { resolved: 0, unresolved: 0, external: 0 },
        globals: new Map(),
        deferredCallFeeds: [],
        deferredMethodUses: [],
        deferredMemberReads: [],
        deferredMemberWrites: [],
        valueCalls: [],
        topLevel: new Map(),
        exports: new Map(),
        reExports: [],
    };
    // A stack to know which scope we're in, so that 2 or more variables with
    // the same name can be found without ambiguity. Created fresh per call so
    // repeated invocations don't leak declarations/uses from earlier walks.
    const stack: Scope[] = [{ name: "global", declarations: [], savedFeedTargets: [], savedFunction: null }];
    state.fileScope = stack[0]!;
    walkVariables(node, results, stack);
    for (const declaration of stack[0]!.declarations) {
        if (!results.topLevel.has(declaration.name)) results.topLevel.set(declaration.name, declaration);
    }
    results.declarations.push(...stack[0]!.declarations);   // save global
    // Re-lookup: Every declaration is walked with pendingUses so it's 
    // time for pending uses to resolve.

    for (const note of state.pendingUses) {
        const found = lookup(note.use.name, note.chain);
        // Nothing binds this name even now that every scope is complete. Two
        // very different reasons for that, and keeping them apart is the whole
        // of gap 11: `console` was never going to be here, while a name this
        // project really does declare failing to bind is the engine falling
        // short. Only THIS note fails either way — the rest are unrelated, so
        // carry on rather than abandoning them.
        if (!found) {
            if (KNOWN_GLOBALS.has(note.use.name)) results.lookups.external++;
            else results.lookups.unresolved++;
            // `process.env.X`, `localStorage.getItem(k)`: data, so the use is kept.
            if (DATA_GLOBALS.includes(note.use.name)) {
                attachUse(globalBinding(results, note.use.name), note.use, note.inReturnStatement, note.fn);
            }
            continue;
        }
        // it's its own start, skip
        if (found.start === note.use.start) {
            continue;
        }
        attachUse(found, note.use, note.inReturnStatement, note.fn);
        results.lookups.resolved++;
    }

    // Must run after the pending-use retry above: a use that resolved late was
    // attached there, and its feeds can hold a placeholder too. Fields first,
    // since a field read's feeds can hold one as well.
    inheritConstructors();
    resolvePendingCalls(results, resolveFields(results));

    const { resolved, unresolved, external } = results.lookups;
    trace("phase", `walk finished — ${resolved} resolved, ${unresolved} unresolved, ${external} external`);
    return results;
}
