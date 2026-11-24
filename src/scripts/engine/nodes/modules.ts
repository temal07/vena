/**
 * Imports and exports.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { ReExport, Results, Scope } from "../../types";
import { newedClassOf } from "../classes";
import { makeBinding } from "../scope";
import { state } from "../state";
import { trace } from "../trace-hook";
import { exportedDeclarationNames, walkVariables } from "../walk";

// import { parse } from "acorn" — each specifier binds a local name
export function visitImport(node: TSESTree.ImportDeclaration, results: Results, stack: Scope[]): void {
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
// falling through to the generic walk at the bottom of walkNode.
export function visitReExport(node: TSESTree.ExportNamedDeclarationWithSource, results: Results, stack: Scope[]): void {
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
}

// Everything this file publishes from its own declarations. Recorded, but
// deliberately *not* returned from: `export const alpha = 1` still has to
// fall through so the VariableDeclaration branch (visitVariableDeclaration) declares `alpha` the
// way it always has. This table only says which names are public, which is
// a different question from which names exist — and the right one to ask
// when another module comes looking for one of them.
export function visitExportNamed(node: TSESTree.ExportNamedDeclarationWithoutSource, results: Results, stack: Scope[]): void {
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
export function visitExportDefaultNew(node: TSESTree.ExportDefaultDeclaration, results: Results, stack: Scope[]): void {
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
}

export function visitExportDefault(node: TSESTree.ExportDefaultDeclaration, results: Results, stack: Scope[]): void {
    const declaration = node.declaration as any;
    const name =
        declaration?.type === "Identifier" ? declaration.name :
        declaration?.id?.name ?? undefined;
    if (name) results.exports.set("default", name);
}

// export * from "./other" — and export * as ns from "./other"
export function visitExportAll(node: TSESTree.ExportAllDeclaration, results: Results, stack: Scope[]): void {
    const source = state.currentResolveSpecifier(node.source.value, state.currentFile);
    const entry: ReExport = { source, star: true };
    // `export * as ns from` republishes the module as a single namespace
    // instead of spilling its names into this one, so it is not a wildcard
    // to search: recorded, but deliberately not followed by name later.
    if (node.exported) entry.namespace = (node.exported as TSESTree.Identifier).name;
    if (node.exportKind === "type") entry.typeOnly = true;
    results.reExports.push(entry);
    trace("reexport", `* ${entry.namespace ? `as ${entry.namespace} ` : ""}from ${node.source.value}`);
}
