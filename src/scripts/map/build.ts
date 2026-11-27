/**
 * build.ts — the broad map of a project: where things start, the functions
 * they go through, and where data leaves the project's own code.
 *
 * It works on any kind of app without knowing what kind it is, from two rules:
 *
 *   leaves   a call from your code into code that isn't yours (a package,
 *            Node or Bun, the browser, Chrome) is where data leaves. The
 *            language's own helpers (string, array, Math, JSON...) don't
 *            count: nothing leaves through them.
 *   starts   a function of yours handed to code that isn't yours is started
 *            by it: `app.get("/users", handler)`, a click listener, a Bun
 *            plugin hook. A file nothing else imports starts when it is run.
 *
 * Every named function is a box; an anonymous one is part of the function it
 * sits in, unless it is handed to outside code (then it is a start of its own).
 *
 * This reads the code with the TypeScript checker, which can say where a
 * called function is declared. It's built when asked for, and not stored.
 */
import { readdirSync, statSync, existsSync } from "fs";
import { join, relative } from "path";
import ts from "typescript";
import { isProjectSource } from "../analyse";

/** Calls that keep what they're given to call later, when something happens:
 *  a request, an event, a timer, a message. A function handed to one of these
 *  starts from outside. Anything else it's handed to (`.map(f)`,
 *  `ts.forEachChild(node, visit)`) runs it right away, as part of the caller. */
const LATER = /^(on[A-Z]\w*|on|once|addEventListener|addListener|subscribe|listen|serve|createServer|use|get|post|put|patch|delete|del|all|head|options|route|handle|register\w*|setTimeout|setInterval|setImmediate|queueMicrotask|requestAnimationFrame|requestIdleCallback|plugin|command|action|watch|observe|define\w*|createRoot|render)$/;
/** Looking at the page, or reading a reply that already came back: nothing
 *  leaves through these. */
const PAGE_READS = /^(querySelector|querySelectorAll|getElementById|getElementsBy\w+|getAttribute|hasAttribute|getBoundingClientRect|getComputedStyle|closest|matches|contains|preventDefault|stopPropagation|json|text|blob|arrayBuffer|formData|addEventListener|removeEventListener|addListener|removeListener)$/;
/** The language's own everyday methods, on lists, text and promises. */
const EVERYDAY = /^(map|flatMap|filter|forEach|some|every|find|findIndex|findLast|reduce|includes|indexOf|join|split|push|pop|shift|unshift|slice|splice|concat|sort|reverse|at|keys|values|entries|toString|trim|trimStart|trimEnd|replace|replaceAll|toLowerCase|toUpperCase|startsWith|endsWith|padStart|padEnd|match|test|then|catch|finally|toFixed|toISOString|getTime)$/;
/** Outside calls that only work something out (paths, timing), or answer a
 *  yes/no question: nothing leaves through them. Kept, but shown quietly. */
const HELPER_MODULES = new Set(["path", "url", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "util", "os", "querystring", "assert", "performance",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame"]);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST = /(^|\/)(tests?|__tests__|__mocks__|e2e|cypress|playwright)\/|\.(test|spec)\.[a-z]+$/;
/** Tool settings (`jest.config.ts`, `vite.config.js`, `jest.preset.js`): they
 *  run, but only inside the tool, not as part of the app. */
const CONFIG = /(^|\/)[^/]*[.-](config|preset|setup)\.[cm]?[jt]sx?$/;

export type Condition = { kind: "if" | "else" | "loop" | "catch" | "case" | "and"; text: string };

/** One of your functions calling another. */
export type Call = {
    to: string;
    line: number;
    /** What it passes, as written: `(graph, index, result)`. */
    args: string;
    /** What it gets back, as a type: `TraceView`. */
    gets?: string;
    when?: Condition;
};

/** A call into code that isn't yours: where data leaves. */
export type Exit = {
    /** Who it goes to: a package (`typescript`), a Node module (`fs`), or a
     *  global (`console`, `Bun`, `fetch`, `document`, `chrome`). */
    to: string;
    /** The call, without its arguments: `writeFileSync`, `Bun.spawn`. */
    call: string;
    line: number;
    args: string;
    gets?: string;
    when?: Condition;
    /** Only works something out or answers yes/no (a path, a check): nothing
     *  really leaves. */
    helper?: boolean;
};

export type Box = {
    id: string;
    name: string;
    /** Relative to the project. */
    file: string;
    line: number;
    endLine: number;
    /** `function` for a function of yours, `file` for a file's top-level code. */
    kind: "function" | "file";
    /** The first sentence of its doc comment, when it has one. */
    doc?: string;
    params: string[];
    returns?: string;
    /** In the order they appear in the code. */
    steps: ({ type: "call" } & Call | { type: "exit" } & Exit)[];
    calledBy: string[];
};

export type Start = {
    box: string;
    /** How it starts, in words or code: `runs src/cli.ts`, `app.get("/users/:id")`. */
    how: string;
    kind: "run" | "handed";
    /** Handed over in the same call, ahead of it, so it runs first: the
     *  `checkLogin` in `app.get("/users/:id", checkLogin, handler)`. A box of
     *  yours, or something from outside (`auth.required`, from express-jwt). */
    before?: { name: string; box?: string; to?: string }[];
};

export type ProjectMap = {
    root: string;
    boxes: Record<string, Box>;
    starts: Start[];
    files: number;
    ms: number;
};

export type MapOptions = { tests?: boolean };

function projectFiles(root: string, tests: boolean): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
            const path = join(dir, name);
            const rel = relative(root, path);
            let st;
            try { st = statSync(path); } catch { continue; }
            if (st.isDirectory()) {
                // A folder with its own .git is another project (a checkout
                // kept inside this one), not part of this one.
                if (isProjectSource(rel + "/x.ts") && !existsSync(join(path, ".git"))) walk(path);
            } else if (SOURCE.test(name) && isProjectSource(rel) && (tests || !TEST.test(rel))) {
                out.push(path);
            }
        }
    };
    walk(root);
    return out;
}

function compilerOptions(root: string): ts.CompilerOptions {
    const base: ts.CompilerOptions = {
        target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
    };
    const configPath = ts.findConfigFile(root, existsSync);
    let options = base;
    if (configPath && configPath.startsWith(root)) {
        const read = ts.readConfigFile(configPath, ts.sys.readFile);
        if (!read.error) options = { ...base, ...ts.parseJsonConfigFileContent(read.config, ts.sys, root).options };
    }
    return { ...options, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, composite: false, incremental: false };
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "…" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** `Bun.file(path).text` for `Bun.file(path).text()`: the call chain, no arguments. */
function calleeText(expr: ts.Expression): string {
    if (ts.isPropertyAccessExpression(expr)) return `${calleeText(expr.expression)}.${expr.name.text}`;
    if (ts.isCallExpression(expr)) return `${calleeText(expr.expression)}()`;
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) return calleeText(expr.expression);
    if (expr.kind === ts.SyntaxKind.ThisKeyword) return "this";
    return clip(oneLine(expr.getText()), 30);
}

function rootIdentifier(expr: ts.Expression): ts.Identifier | undefined {
    while (true) {
        if (ts.isIdentifier(expr)) return expr;
        if (ts.isPropertyAccessExpression(expr) || ts.isCallExpression(expr) || ts.isElementAccessExpression(expr) || ts.isNewExpression(expr) ||
            ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr)) { expr = expr.expression; continue; }
        return undefined;
    }
}

/** The first sentence of the doc comment right before `node`. */
function docOf(node: ts.Node, sf: ts.SourceFile): string | undefined {
    const ranges = ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? [];
    const last = [...ranges].reverse().find((r) => sf.text.slice(r.pos, r.pos + 3) === "/**");
    if (!last) return undefined;
    const text = sf.text.slice(last.pos + 3, last.end - 2)
        .split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).join("\n").trim();
    // Up to the first blank line or `@tag` line (`@route`, `@param`, `@returns`).
    const para = text.split(/\n\s*\n|\n\s*@|^@/)[0]!.replace(/\s+/g, " ").trim();
    const sentence = para.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() ?? para;
    return sentence ? clip(sentence, 160) : undefined;
}

/** Where a declaration outside the project lives, or `core` for the
 *  language's own helpers. */
function outsideKind(decl: ts.Declaration): "core" | "outside" {
    const file = decl.getSourceFile().fileName;
    if (/\/typescript\/lib\/lib\.(es|decorators|scripthost)/.test(file)) return "core";
    return "outside";
}

function packageOf(file: string): string | undefined {
    const m = file.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g);
    if (!m) return undefined;
    const name = m[m.length - 1]!.replace(/^node_modules\//, "").replace(/\/$/, "");
    if (name === "@types/node") return "Node";
    if (name === "bun-types" || name === "@types/bun") return "Bun";
    return name.replace(/^@types\//, "");
}

export function buildMap(root: string, options: MapOptions = {}): ProjectMap {
    const started = performance.now();
    const files = projectFiles(root, options.tests ?? false);
    const fileSet = new Set(files);
    const program = ts.createProgram(files, compilerOptions(root));
    const checker = program.getTypeChecker();
    const sources = program.getSourceFiles().filter((sf) => fileSet.has(sf.fileName));

    const boxes: Record<string, Box> = {};
    const boxOf = new Map<ts.Node, string>();
    const starts: Start[] = [];
    const rel = (sf: ts.SourceFile) => relative(root, sf.fileName);
    const lineOf = (sf: ts.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    const resolve = (node: ts.Node): ts.Symbol | undefined => {
        let sym = checker.getSymbolAtLocation(node);
        if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
        return sym;
    };
    /** The function a declaration names, if it names one. */
    const functionOfDecl = (decl: ts.Node): ts.Node | undefined => {
        if (isFunctionLike(decl)) return decl;
        if ((ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) && decl.initializer && isFunctionLike(decl.initializer)) return decl.initializer;
        if (ts.isShorthandPropertyAssignment(decl)) return undefined;
        return undefined;
    };

    /** The module outside the project a name comes from: imported from it
     *  (`import { readFileSync } from "fs"`), or made by something imported
     *  from it (`const app = express()`). Read from the code as written, so it
     *  works when the package isn't installed. */
    const moduleOf = (id: ts.Identifier, depth = 0): string | undefined => {
        const sym = checker.getSymbolAtLocation(id);
        let decl = sym?.declarations?.[0];
        if (!decl) return undefined;
        if (ts.isImportSpecifier(decl) || ts.isImportClause(decl) || ts.isNamespaceImport(decl)) {
            let n: ts.Node = decl;
            while (!ts.isImportDeclaration(n)) n = n.parent;
            const spec = (n.moduleSpecifier as ts.StringLiteral).text;
            const r = ts.resolveModuleName(spec, decl.getSourceFile().fileName, program.getCompilerOptions(), ts.sys).resolvedModule;
            if (!(r && fileSet.has(r.resolvedFileName)) && !spec.startsWith(".")) return spec.replace(/^node:/, "");
            // Imported from another file of yours (`import { db } from "./db"`):
            // look at how it's made there.
            const real = sym!.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym!).declarations?.[0] : undefined;
            if (!real) return undefined;
            decl = real;
        }
        if (depth >= 3 || !fileSet.has(decl.getSourceFile().fileName)) return undefined;
        // Its declared type comes from a package: `(res: Response)` with
        // Response imported from express.
        if ((ts.isParameter(decl) || ts.isVariableDeclaration(decl)) && decl.type && ts.isTypeReferenceNode(decl.type)) {
            let name: ts.EntityName = decl.type.typeName;
            while (ts.isQualifiedName(name)) name = name.left;
            const from = moduleOf(name, depth + 1);
            if (from) return from;
        }
        // Made by something from a package: `express()`, `new pg.Pool()`,
        // `global.prisma || new PrismaClient()`.
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
            const made = (e: ts.Expression): string | undefined => {
                while (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
                if (ts.isBinaryExpression(e) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(e.operatorToken.kind)) return made(e.right) ?? made(e.left);
                if (ts.isConditionalExpression(e)) return made(e.whenTrue) ?? made(e.whenFalse);
                if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
                    const id = rootIdentifier(e.expression);
                    return id ? moduleOf(id, depth + 1) : undefined;
                }
                return undefined;
            };
            return made(decl.initializer);
        }
        return undefined;
    };

    /** A name that isn't a global at all, just one the checker couldn't
     *  place: a parameter or variable of yours. */
    const isLocalName = (id: ts.Identifier): boolean => {
        for (let n: ts.Node = id.parent; n; n = n.parent) {
            if (isFunctionLike(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text)) return true;
        }
        return false;
    };

    type Callee =
        | { kind: "box"; id: string }
        | { kind: "core" }
        | { kind: "outside"; to: string; call: string }
        | { kind: "unknown" };
    const classify = (call: ts.CallExpression | ts.NewExpression): Callee => {
        const expr = call.expression;
        const nameNode = ts.isPropertyAccessExpression(expr) ? expr.name : ts.isIdentifier(expr) ? expr : undefined;
        if (!nameNode) return { kind: "unknown" };
        const sym = resolve(nameNode);
        const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        const rootId = rootIdentifier(expr);
        if (decl && fileSet.has(decl.getSourceFile().fileName)) {
            const fn = functionOfDecl(decl);
            const id = fn && boxOf.get(fn);
            return id ? { kind: "box", id } : { kind: "unknown" };
        }
        if (decl && outsideKind(decl) === "core") return { kind: "core" };
        if (ts.isIdentifier(expr) && expr.text === "require") return { kind: "core" };
        // Without the package's types, `articles.map(...)` on a list a package
        // gave back can't be told from the package's own methods by type. The
        // language's everyday methods are recognised by name instead.
        if (!decl && ts.isPropertyAccessExpression(expr) && EVERYDAY.test(expr.name.text)) return { kind: "core" };
        // Who it goes to: the module the call's first name comes from, as
        // written (`fs`, `express`, even when it isn't installed), or the
        // global it starts at (console, Bun, document, fetch).
        const viaImport = rootId && moduleOf(rootId);
        // A global nothing declares (`chrome`, `browser` without their types
        // installed) is still the platform's, not yours.
        const rootSym = rootId && checker.getSymbolAtLocation(rootId);
        const undeclaredGlobal = rootId && !rootSym && !isLocalName(rootId) ? rootId.text : undefined;
        if (!decl && !viaImport && !undeclaredGlobal) return { kind: "unknown" };
        let to = viaImport ?? undeclaredGlobal;
        if (!to && rootId) {
            const rootDecl = rootSym?.declarations?.[0];
            if (rootDecl && !fileSet.has(rootDecl.getSourceFile().fileName)) to = rootId.text;
        }
        const declFile = decl?.getSourceFile().fileName ?? "";
        to ??= /\/typescript\/lib\/lib\.(dom|webworker)/.test(declFile) ? "browser" : packageOf(declFile) ?? "outside";
        to = to === "bun" ? "Bun" : to === "document" ? "the page" : to;
        if (to === "browser" && ts.isPropertyAccessExpression(expr) && !/^(fetch|Response|Request|URL|Headers)$/.test(rootId?.text ?? "")) {
            const owner = decl?.parent && ts.isInterfaceDeclaration(decl.parent) ? decl.parent.name.text : "";
            if (/Element|Node|Document|DOMTokenList|EventTarget|CSSStyle/.test(owner)) to = "the page";
        }
        return { kind: "outside", to, call: calleeText(expr) };
    };

    /** `app.get("/users/:id")`: the call, and its first string argument if any. */
    const howHanded = (call: ts.CallExpression | ts.NewExpression) => {
        const first = call.arguments?.find((a) => ts.isStringLiteralLike(a));
        const callee = calleeText(call.expression);
        // `chrome.runtime.onMessage.addListener(fn)` reads best as the event itself.
        if (!first && /\.addListener$/.test(callee)) return callee.replace(/\.addListener$/, "");
        return `${callee}(${first ? JSON.stringify((first as ts.StringLiteralLike).text) : ""})`;
    };
    /** The call a function is handed to directly, as an argument or as a
     *  property of an object argument: `plugin({ setup(build) {} })`. */
    const handedTo = (fn: ts.Node): (ts.CallExpression | ts.NewExpression) | undefined => {
        const call = handedToCall(fn);
        return call && keepsForLater(call) ? call : undefined;
    };
    const keepsForLater = (call: ts.CallExpression | ts.NewExpression) => {
        const e = call.expression;
        const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : "";
        return LATER.test(name) && classify(call).kind === "outside";
    };
    const handedToCall = (fn: ts.Node): (ts.CallExpression | ts.NewExpression) | undefined => {
        let n: ts.Node = fn;
        if ((ts.isPropertyAssignment(n.parent) && n.parent.initializer === n)) n = n.parent;
        if (ts.isObjectLiteralElementLike(n) && ts.isObjectLiteralExpression(n.parent)) n = n.parent;
        while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent)) n = n.parent;
        const p = n.parent;
        if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(n as ts.Expression)) return p;
        return undefined;
    };

    const nameOf = (fn: ts.FunctionLikeDeclaration): string | undefined => {
        if (ts.isConstructorDeclaration(fn)) return `${(fn.parent as ts.ClassDeclaration).name?.text ?? "class"}.constructor`;
        if (fn.name && (ts.isIdentifier(fn.name) || ts.isStringLiteral(fn.name))) {
            const own = fn.name.text;
            if (ts.isClassLike(fn.parent)) return `${fn.parent.name?.text ?? "class"}.${own}`;
            return own;
        }
        const p = fn.parent;
        if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
        if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return p.name.text;
        if (ts.isExportAssignment(p)) return "default export";
        return undefined;
    };

    const addBox = (sf: ts.SourceFile, node: ts.Node, name: string, kind: Box["kind"], fn?: ts.FunctionLikeDeclaration) => {
        const line = lineOf(sf, node.getStart(sf));
        const id = kind === "file" ? `${rel(sf)}` : `${rel(sf)}:${line}:${name}`;
        let returns: string | undefined;
        if (fn) {
            const sig = checker.getSignatureFromDeclaration(fn);
            if (sig) returns = typeText(sig.getReturnType());
        }
        const docNode = fn && !ts.isFunctionDeclaration(fn) && !ts.isMethodDeclaration(fn) ? (ts.isVariableDeclaration(fn.parent) ? fn.parent.parent.parent : fn.parent) : node;
        boxes[id] = {
            id, name, file: rel(sf), line, endLine: lineOf(sf, node.getEnd()), kind,
            doc: kind === "file" ? fileDoc(sf) : docOf(docNode, sf),
            params: fn ? fn.parameters.map((p) => clip(oneLine(p.name.getText(sf)), 30)) : [],
            returns, steps: [], calledBy: [],
        };
        boxOf.set(node, id);
        return id;
    };

    const typeText = (t: ts.Type): string | undefined => {
        let s = checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);
        const m = s.match(/^Promise<(.*)>$/);
        if (m) s = m[1]!;
        if (s === "void" || s === "any" || s === "unknown" || s === "undefined") return undefined;
        return clip(s, 60);
    };
    const fileDoc = (sf: ts.SourceFile): string | undefined => {
        const first = sf.statements[0];
        if (!first) return undefined;
        const d = docOf(first, sf);
        return d?.replace(/^\S+\.(ts|js|tsx|jsx)\s+[—-]\s+/, "");
    };

    // 1. Every box: named functions, functions handed to outside code, and each file's top level.
    for (const sf of sources) {
        addBox(sf, sf, rel(sf), "file");
        const visit = (node: ts.Node) => {
            if (isFunctionLike(node) && node.body) {
                const name = nameOf(node);
                const to = handedTo(node);
                if (name || to) addBox(sf, node, name ?? `on ${to ? howHanded(to) : "?"}`, "function", node);
            }
            ts.forEachChild(node, visit);
        };
        ts.forEachChild(sf, visit);
    }

    // 2. What each box does, in order; and how boxes start.
    const conditionOf = (node: ts.Node, stop: ts.Node, sf: ts.SourceFile): Condition | undefined => {
        let child = node;
        for (let p = node.parent; p && p !== stop; child = p, p = p.parent) {
            const t = (e: ts.Node) => clip(oneLine(e.getText(sf)), 50);
            if (ts.isIfStatement(p) && child !== p.expression) return { kind: child === p.elseStatement ? "else" : "if", text: t(p.expression) };
            if (ts.isConditionalExpression(p) && child !== p.condition) return { kind: child === p.whenFalse ? "else" : "if", text: t(p.condition) };
            if (ts.isBinaryExpression(p) && child === p.right && (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken || p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
                return { kind: p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? "if" : "else", text: t(p.left) };
            if (ts.isCaseClause(p)) return { kind: "case", text: t(p.expression) };
            if (ts.isCatchClause(p)) return { kind: "catch", text: "an error" };
            if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && child === p.statement) return { kind: "loop", text: `each of ${t(p.expression)}` };
            if ((ts.isForStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && child === p.statement) return { kind: "loop", text: "a loop" };
            if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && /^(forEach|map|flatMap|filter|some|every|find|reduce)$/.test(p.expression.name.text) && child !== p.expression)
                return { kind: "loop", text: `each of ${t(p.expression.expression)}` };
        }
        return undefined;
    };

    /** The functions handed to the same call ahead of `arg`. */
    const runsBefore = (call: ts.CallExpression | ts.NewExpression, arg: ts.Node): Start["before"] => {
        const out: NonNullable<Start["before"]> = [];
        for (const a of call.arguments ?? []) {
            if (a === arg || (arg.pos >= a.pos && arg.end <= a.end)) break;
            if (ts.isStringLiteralLike(a) || ts.isNumericLiteral(a) || ts.isObjectLiteralExpression(a)) continue;
            const name = clip(oneLine(a.getText(a.getSourceFile())), 40);
            const target = ts.isPropertyAccessExpression(a) ? a.name : ts.isIdentifier(a) ? a : undefined;
            const sym = target && resolve(target);
            const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
            const fn = decl && functionOfDecl(decl);
            const box = fn && boxOf.get(fn);
            if (box) { out.push({ name, box }); continue; }
            // Made by a package, maybe through a file of yours: `auth.required = jwt({...})`.
            let to: string | undefined;
            if (decl && (ts.isPropertyAssignment(decl) || ts.isVariableDeclaration(decl)) && decl.initializer && (ts.isCallExpression(decl.initializer) || ts.isNewExpression(decl.initializer))) {
                const id = rootIdentifier(decl.initializer.expression);
                to = id && moduleOf(id);
            }
            const id = rootIdentifier(a as ts.Expression);
            to ??= id && moduleOf(id);
            out.push({ name, ...(to ? { to } : {}) });
        }
        return out.length ? out : undefined;
    };

    const boxOfName = (id: ts.Identifier): string | undefined => {
        const decl = resolve(id)?.valueDeclaration;
        const fn = decl && functionOfDecl(decl);
        return fn ? boxOf.get(fn) : undefined;
    };

    const argsText = (call: ts.CallExpression | ts.NewExpression, sf: ts.SourceFile) =>
        `(${(call.arguments ?? []).map((a) => clip(oneLine(a.getText(sf)), 28)).join(", ")})`;

    for (const sf of sources) {
        const walk = (node: ts.Node, owner: string, ownerNode: ts.Node) => {
            if (node !== ownerNode && boxOf.has(node)) {
                const id = boxOf.get(node)!;
                const to = handedTo(node);
                if (to) starts.push({ box: id, how: howHanded(to), kind: "handed", before: runsBefore(to, node) });
                ts.forEachChild(node, (child) => walk(child, id, node));
                return;
            }
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                const c = classify(node);
                const line = lineOf(sf, node.getStart(sf));
                const sig = checker.getResolvedSignature(node);
                const gets = sig ? typeText(sig.getReturnType()) : undefined;
                const when = conditionOf(node, ownerNode, sf);
                if (c.kind === "box") {
                    boxes[owner]!.steps.push({ type: "call", to: c.id, line, args: argsText(node, sf), gets, when });
                    if (!boxes[c.id]!.calledBy.includes(owner)) boxes[c.id]!.calledBy.push(owner);
                } else if (c.kind === "outside") {
                    const method = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
                    // Handing over a function to call later is how something
                    // starts, not data leaving.
                    const handsOverFunction = (node.arguments ?? []).some((a) => isFunctionLike(a) || (ts.isIdentifier(a) && !!boxOfName(a)));
                    const helper = HELPER_MODULES.has(c.to) || gets === "boolean" || (handsOverFunction && keepsForLater(node)) ||
                        ((c.to === "browser" || c.to === "the page") && (PAGE_READS.test(method) || EVERYDAY.test(method)));
                    boxes[owner]!.steps.push({ type: "exit", to: c.to, call: c.call, line, args: argsText(node, sf), gets, when, ...(helper ? { helper } : {}) });
                    // A function of yours handed over by name: `addEventListener("click", onClick)`
                    // starts later; `ts.forEachChild(node, visit)` runs it now, from here.
                    const later = keepsForLater(node);
                    for (const arg of node.arguments ?? []) {
                        const named = ts.isIdentifier(arg) ? arg : undefined;
                        const decl = named && resolve(named)?.valueDeclaration;
                        const fn = decl && functionOfDecl(decl);
                        const id = fn && boxOf.get(fn);
                        if (!id) continue;
                        if (later) starts.push({ box: id, how: howHanded(node), kind: "handed", before: runsBefore(node, arg) });
                        else {
                            boxes[owner]!.steps.push({ type: "call", to: id, line, args: `(via ${c.call})`, when });
                            if (!boxes[id]!.calledBy.includes(owner)) boxes[id]!.calledBy.push(owner);
                        }
                    }
                }
            }
            ts.forEachChild(node, (child) => walk(child, owner, ownerNode));
        };
        const fileId = boxOf.get(sf)!;
        ts.forEachChild(sf, (child) => walk(child, fileId, sf));
    }

    // A file nothing else imports runs on its own: an entry point.
    const imported = new Set<string>();
    for (const sf of sources) {
        for (const st of sf.statements) {
            const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : undefined;
            if (!spec) continue;
            const r = ts.resolveModuleName(spec, sf.fileName, program.getCompilerOptions(), ts.sys).resolvedModule;
            if (r && fileSet.has(r.resolvedFileName)) imported.add(r.resolvedFileName);
        }
        ts.forEachChild(sf, function find(n): void {
            if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
                const r = ts.resolveModuleName(n.arguments[0].text, sf.fileName, program.getCompilerOptions(), ts.sys).resolvedModule;
                if (r && fileSet.has(r.resolvedFileName)) imported.add(r.resolvedFileName);
            }
            ts.forEachChild(n, find);
        });
    }
    // What package.json says runs: its commands (`bin`), `main`, and scripts
    // that run a file (`"dev": "bun src/server.ts"`).
    const named = new Map<string, string>();
    try {
        const pkg = JSON.parse(ts.sys.readFile(join(root, "package.json")) ?? "{}");
        const bin = typeof pkg.bin === "string" ? { [pkg.name ?? "main"]: pkg.bin } : pkg.bin ?? {};
        for (const [cmd, path] of Object.entries(bin)) named.set(join(root, String(path)), `the \`${cmd}\` command`);
        if (typeof pkg.main === "string") named.set(join(root, pkg.main), named.get(join(root, pkg.main)) ?? "the package's main file");
        for (const [script, line] of Object.entries(pkg.scripts ?? {})) {
            for (const word of String(line).split(/\s+/)) {
                if (SOURCE.test(word) && fileSet.has(join(root, word)) && !named.has(join(root, word))) named.set(join(root, word), `\`npm run ${script}\``);
            }
        }
    } catch { /* no package.json, or not JSON */ }
    for (const sf of [...sources].reverse()) {
        const id = boxOf.get(sf)!;
        if (boxes[id]!.steps.length === 0) continue;
        if (CONFIG.test(rel(sf)) && !named.has(sf.fileName)) continue;
        if (named.has(sf.fileName)) starts.unshift({ box: id, how: `runs as ${named.get(sf.fileName)}`, kind: "run" });
        else if (!imported.has(sf.fileName)) starts.unshift({ box: id, how: `runs ${rel(sf)}`, kind: "run" });
    }
    // Drop file boxes that do nothing at the top level.
    for (const sf of sources) {
        const id = boxOf.get(sf)!;
        if (boxes[id]!.steps.length === 0) delete boxes[id];
    }

    // Commands first, then files that run on their own, then what outside code starts.
    const rank = (s: Start) => (s.kind === "run" ? (s.how.startsWith("runs as") ? 0 : 1) : 2);
    starts.sort((a, b) => rank(a) - rank(b));
    const seen = new Set<string>();
    const unique = starts.filter((s) => { const k = `${s.box}|${s.how}`; if (seen.has(k)) return false; seen.add(k); return true; });
    return { root, boxes, starts: unique, files: sources.length, ms: performance.now() - started };
}
