/**
 * TypeScript-only syntax: interfaces, type aliases, enums, and type
 * annotations that carry no runtime value.
 */
import { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Results, Scope } from "../../types";
import { typeNameOf } from "../classes";
import { makeBinding } from "../scope";
import { walkVariables } from "../walk";

// TS-only declarations: interface Config, type Result
// return to avoid getting TS declarations treated as references
// Note: enum needs a separate handling since there could be variables inside
export function visitTypeDeclaration(node: TSESTree.TSInterfaceDeclaration | TSESTree.TSTypeAliasDeclaration, results: Results, stack: Scope[]): void {
   const typeBinding = makeBinding(node.id, "declaration", "type");
   // `interface B extends A`: what implements B implements A too.
   if (node.type === "TSInterfaceDeclaration") {
       const parents = node.extends.flatMap((h) => h.expression.type === "Identifier" ? [h.expression.name] : []);
       if (parents.length > 0) typeBinding.typeParents = parents;
   }
   // `type H = (c: Ctx, next: Next) => …` — what each parameter is.
   if (node.type === "TSTypeAliasDeclaration" && node.typeAnnotation.type === "TSFunctionType") {
       typeBinding.fnParamTypes = node.typeAnnotation.params.map((param) =>
           "typeAnnotation" in param ? typeNameOf(param.typeAnnotation) : undefined);
   }
   stack[stack.length - 1]!.declarations.push(typeBinding);
}

// For Enums, only go into the declared variables. 
// (variables are in the `initializer` prop)
export function visitEnum(node: TSESTree.TSEnumDeclaration, results: Results, stack: Scope[]): void {
    stack[stack.length - 1]!.declarations.push(makeBinding(node.id, "declaration", "type"));
    for (const member of node.body.members) {
        walkVariables(member.initializer!, results, stack);
    }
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
export function skipTypeSyntax(node: TSESTree.Node, results: Results, stack: Scope[]): void {
}
