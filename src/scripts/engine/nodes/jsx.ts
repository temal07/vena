/**
 * JSX elements as the calls they are. `<C a={x} {...rest}>{kid}</C>` means
 * calling C with one props object, `{ a: x, ...rest, children: kid }`, so it
 * is walked as exactly that call and resolved like any other: `x` lands in
 * C's `props.a`, or in `a` of a destructured `({ a })`, across files too.
 *
 * Which elements are calls is the language's rule, not ours: a lowercase or
 * dashed tag (`<div>`, `<my-widget>`) or a namespaced one (`<svg:rect>`) is
 * a built-in element and calls nothing; any other name, or a dotted one
 * (`<Menu.Item>`), is a value in scope.
 */
import type { TSESTree } from "@typescript-eslint/typescript-estree";
import type { Results, Scope } from "../../types";
import { walkVariables } from "../walk";
import { chainOf, lookup } from "../scope";

type Synthetic = Record<string, unknown> & { type: string };

/** The callee an element's name stands for, or undefined for a built-in tag. */
function calleeOf(name: TSESTree.JSXTagNameExpression): Synthetic | undefined {
    const at = { range: name.range, loc: name.loc };
    if (name.type === "JSXIdentifier") {
        if (name.name === "this") return { type: "ThisExpression", ...at };
        // TypeScript's own test (isIntrinsicJsxName): a-z first, or a dash.
        if (/^[a-z]/.test(name.name) || name.name.includes("-")) return undefined;
        return { type: "Identifier", name: name.name, ...at };
    }
    if (name.type === "JSXMemberExpression") {
        const object = name.object.type === "JSXIdentifier" && name.object.name === "this"
            ? { type: "ThisExpression", range: name.object.range, loc: name.object.loc }
            : name.object.type === "JSXIdentifier"
                ? { type: "Identifier", name: name.object.name, range: name.object.range, loc: name.object.loc }
                : calleeOf(name.object);
        if (!object) return undefined;
        return {
            type: "MemberExpression", object, computed: false, optional: false,
            property: { type: "Identifier", name: name.property.name, range: name.property.range, loc: name.property.loc },
            ...at,
        };
    }
    return undefined;   // JSXNamespacedName: a built-in
}

/** The element's children that carry a value: not whitespace or `{}`. */
function valueChildren(node: TSESTree.JSXElement): TSESTree.JSXChild[] {
    return node.children.filter((child) =>
        !(child.type === "JSXText" && child.value.trim() === "") &&
        !(child.type === "JSXExpressionContainer" && child.expression.type === "JSXEmptyExpression"));
}

/** The name a component starts with: `Menu` in `<Menu.Item>` or `Menu.Item`. */
function rootName(name: TSESTree.Node): string | undefined {
    if (name.type === "JSXIdentifier" || name.type === "Identifier") return name.name;
    if (name.type === "JSXMemberExpression" || name.type === "MemberExpression") return rootName(name.object);
    return undefined;
}

/** The binding a name has where it is written, when it is an import. */
function importOf(name: string | undefined, stack: Scope[]) {
    const bound = name === undefined ? undefined : lookup(name, chainOf(stack));
    return bound?.kind === "import" ? bound : undefined;
}

/**
 * A component imported from a package (`source` stays a bare specifier;
 * ours are rewritten to a path): there is no code of ours to resolve the
 * call into, so its props would only pass through it to where the element
 * goes. They go there directly, as for a built-in tag.
 */
function fromPackage(component: TSESTree.Node, stack: Scope[]): boolean {
    const bound = importOf(rootName(component), stack);
    return bound?.source !== undefined && !bound.source.startsWith("/");
}

/** Returns true when the element was walked as a call, children included. */
export function visitJsxElement(node: TSESTree.JSXElement, results: Results, stack: Scope[]): boolean {
    const callee = calleeOf(node.openingElement.name);
    if (!callee || fromPackage(node.openingElement.name, stack)) return false;
    const key = (name: string, at: TSESTree.Node): Synthetic =>
        ({ type: "Identifier", name, range: at.range, loc: at.loc });
    // Each prop's value is the real attribute node, so what is read inside
    // it keeps its own path from the file down (`rendered as a`, how.ts).
    const properties: Synthetic[] = node.openingElement.attributes.map((attribute) => {
        if (attribute.type === "JSXSpreadAttribute") return attribute as unknown as Synthetic;
        const name = attribute.name.type === "JSXNamespacedName"
            ? `${attribute.name.namespace.name}:${attribute.name.name.name}`
            : attribute.name.name;
        return {
            type: "Property", key: key(name, attribute.name), value: attribute, computed: false,
            kind: "init", method: false, shorthand: false, range: attribute.range, loc: attribute.loc,
        };
    });
    const children = valueChildren(node);
    if (children.length > 0) {
        const value = children.length === 1
            ? children[0]
            : { type: "ArrayExpression", elements: children, range: node.range, loc: node.loc };
        properties.push({
            type: "Property", key: key("children", node), value, computed: false,
            kind: "init", method: false, shorthand: false, range: node.range, loc: node.loc,
        });
    }
    const call = {
        type: "CallExpression", callee, optional: false,
        arguments: [{ type: "ObjectExpression", properties, range: node.openingElement.range, loc: node.openingElement.loc }],
        range: node.range, loc: node.loc,
    };
    walkVariables(call as unknown as TSESTree.CallExpression, results, stack);
    return true;
}

/**
 * `createElement(C, props, ...children)` is what `<C {...props}>{children}</C>`
 * compiles to, written out: walked as `C({ ...props, children })`, so the
 * children land in `props.children` as they do in JSX — one child as itself,
 * several as an array. Only TypeScript's default JSX factory counts —
 * `createElement` from "react", or `React.createElement` — the function the
 * compiler itself turns JSX into; a project's own `jsxFactory` setting isn't
 * read yet. A tag name (`createElement("div")`) calls nothing, and a package
 * component is skipped as in JSX.
 */
export function visitFactoryCall(node: TSESTree.CallExpression, results: Results, stack: Scope[]): boolean {
    const [component, props, ...children] = node.arguments;
    if (!component || !isJsxFactory(node.callee, stack)) return false;
    if (component.type !== "Identifier" && component.type !== "MemberExpression") return false;
    if (fromPackage(component, stack)) return false;
    const call = { type: "CallExpression", callee: component, optional: false, arguments: propsWithChildren(node, props, children), range: node.range, loc: node.loc };
    walkVariables(call as unknown as TSESTree.CallExpression, results, stack);
    return true;
}

/**
 * The one props argument C is called with. Without children it is the props
 * argument as written. With children it is an object of the props' own
 * fields plus `children`: a literal's properties are taken as they are, any
 * other value is spread into it (what React itself does with it), and `null`
 * or `undefined` adds no fields. A spread in the props' place
 * (`createElement(C, ...args)`) hides which argument is which, so it is
 * passed on as written and the children with it.
 */
function propsWithChildren(node: TSESTree.CallExpression, props: TSESTree.CallExpressionArgument | undefined, children: TSESTree.CallExpressionArgument[]): Synthetic[] {
    const asIs = [props, ...children].filter((a) => a !== undefined) as unknown as Synthetic[];
    if (children.length === 0 || !props || props.type === "SpreadElement") return asIs;
    const at = (from: TSESTree.Node, to: TSESTree.Node) =>
        ({ range: [from.range[0], to.range[1]], loc: { start: from.loc.start, end: to.loc.end } });
    const empty = (props.type === "Literal" && props.value === null) ||
        (props.type === "Identifier" && props.name === "undefined");
    const fields: Synthetic[] = props.type === "ObjectExpression"
        ? [...props.properties] as unknown as Synthetic[]
        : empty ? [] : [{ type: "SpreadElement", argument: props, ...at(props, props) }];
    const first = children[0]!, last = children[children.length - 1]!;
    // A spread child (`...kids`) is an array of children either way.
    const value = children.length === 1 && first.type !== "SpreadElement"
        ? first
        : { type: "ArrayExpression", elements: children, ...at(first, last) };
    fields.push({
        type: "Property", key: { type: "Identifier", name: "children", ...at(first, last) }, value, computed: false,
        kind: "init", method: false, shorthand: false, ...at(first, last),
    });
    return [{ type: "ObjectExpression", properties: fields, ...at(props, last) }];
}

function isJsxFactory(callee: TSESTree.Node, stack: Scope[]): boolean {
    if (callee.type === "Identifier") {
        const bound = importOf(callee.name, stack);
        return bound?.source === "react" && bound.imported === "createElement";
    }
    if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" &&
        callee.property.name === "createElement" && callee.object.type === "Identifier") {
        const bound = importOf(callee.object.name, stack);
        return bound?.source === "react" && (bound.imported === "default" || bound.imported === "*");
    }
    return false;
}
