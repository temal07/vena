/**
 * The AST walk itself: walkNode visits every node of a file and records
 * declarations, uses and feeds.
 */
import type { Binding, Kind, Results, Scope } from "../types";
import { TSESTree } from "@typescript-eslint/typescript-estree";
import { typeNameOf } from "./classes";
import { makeBinding } from "./scope";
import { state } from "./state";
import { trace } from "./trace-hook";
import { visitPropertyDefinition, declareClass, visitMethodDefinition, enterClass, leaveClass } from "./nodes/classes";
import { visitFor, visitForOf, visitSwitch, visitStaticBlock, visitReturn, enterBlock, visitCatch, leaveBlock } from "./nodes/control";
import { visitIdentifier, visitVariableDeclaration, visitProperty } from "./nodes/declarations";
import { visitAssignment, visitMember } from "./nodes/expressions";
import { enterFunction, visitCall, leaveFunction } from "./nodes/functions";
import { visitFactoryCall, visitJsxElement } from "./nodes/jsx";
import { visitImport, visitReExport, visitExportNamed, visitExportDefaultNew, visitExportDefault, visitExportAll } from "./nodes/modules";
import { visitTypeDeclaration, visitEnum, skipTypeSyntax } from "./nodes/typescript";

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

/**
 * Visit one node. Each kind of node has a handler in nodes/. The order of the
 * checks below matters, and so does which ones `return`:
 *
 *   - a check followed by `return` handles the node completely, children
 *     included, so the generic walk at the bottom never sees it;
 *   - a check without one does its part (opens a scope, declares a name) and
 *     lets the node fall through to the generic walk of its children;
 *   - enter/leave pairs (functions, blocks, classes) wrap that generic walk.
 */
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
    if (node.type === "Identifier") visitIdentifier(node, results, stack);
    if (node.type === "ImportDeclaration") visitImport(node, results, stack);
    if (node.type === "ExportNamedDeclaration" && node.source) {
        visitReExport(node, results, stack);
        return;
    }
    if (node.type === "ExportNamedDeclaration" && !node.source) visitExportNamed(node, results, stack);
    if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "NewExpression") {
        visitExportDefaultNew(node, results, stack);
        return;
    }
    if (node.type === "ExportDefaultDeclaration") visitExportDefault(node, results, stack);
    if (node.type === "ExportAllDeclaration") {
        visitExportAll(node, results, stack);
        return;
    }
    if (node.type === "VariableDeclaration") {
        visitVariableDeclaration(node, results, stack);
        return;
    }
    if (node.type === "ForStatement") {
        visitFor(node, results, stack);
        return;
    }
    if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
        visitForOf(node, results, stack);
        return;
    }
    if (node.type === "SwitchStatement") {
        visitSwitch(node, results, stack);
        return;
    }
    if (node.type === "StaticBlock") {
        visitStaticBlock(node, results, stack);
        return;
    }
    if (node.type === "Property") {
        visitProperty(node, results, stack);
        return;
    }
    if (node.type === "ReturnStatement") {
        visitReturn(node, results, stack);
        return;
    }
    if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
    ) enterFunction(node, results, stack);
    if (node.type === "CallExpression" && visitFactoryCall(node, results, stack)) return;
    if (node.type === "CallExpression" || node.type === "NewExpression") {
        if (visitCall(node, results, stack)) return;
    }
    if (node.type === "JSXElement") {
        if (visitJsxElement(node, results, stack)) return;
    }
    if (node.type === "BlockStatement") enterBlock(node, results, stack);
    if (node.type === "CatchClause") {
        visitCatch(node, results, stack);
        return;
    }
    if (node.type === "PropertyDefinition" || node.type === "TSAbstractPropertyDefinition") {
        visitPropertyDefinition(node, results, stack);
        return;
    }
    if (node.type === "ClassDeclaration") declareClass(node, results, stack);
    if (node.type === "MethodDefinition" || node.type === "TSAbstractMethodDefinition") {
        visitMethodDefinition(node, results, stack);
        return;
    }
    if (node.type === "AssignmentExpression") {
        visitAssignment(node, results, stack);
        return;
    }
    if (node.type === "MemberExpression") {
        visitMember(node, results, stack);
        return;
    }
    if (
        node.type === "TSInterfaceDeclaration" ||
        node.type === "TSTypeAliasDeclaration"
    ) {
        visitTypeDeclaration(node, results, stack);
        return;
    }
    if (node.type === "TSEnumDeclaration") {
        visitEnum(node, results, stack);
        return;
    }
    if (
        node.type === "TSTypeAnnotation" ||
        node.type === "TSTypeParameter" ||
        node.type === "TSTypeReference" ||
        node.type === "TSClassImplements"
    ) {
        skipTypeSyntax(node, results, stack);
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
    if (isClass) enterClass(node, results, stack);

    // `(x) => x + 1`: an arrow without braces returns its body, as
    // `{ return x + 1 }` would. Its parameters and defaults aren't returned.
    const conciseBody = node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement" ? node.body : undefined;
    for (const value of Object.values(node)) {
        if (value === conciseBody) {
            const previous = state.inReturnStatement;
            state.inReturnStatement = true;
            walkVariables(value, results, stack);
            state.inReturnStatement = previous;
            continue;
        }
        walkVariables(value, results, stack);
    }
    if (isClass) leaveClass(node, results, stack);
    if (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression") leaveFunction(node, results, stack);
    if (node.type === "BlockStatement") leaveBlock(node, results, stack);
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
export function exportedDeclarationNames(declaration: TSESTree.Node | null | undefined): string[] {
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
