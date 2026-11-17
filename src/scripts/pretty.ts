/**
 * pretty.ts — the trace laid out for a person reading it in a terminal.
 *
 * The plain format (formatTrace in query.ts) is what agents read, and the
 * benchmark was tuned against it, so it stays as it is. This one answers the
 * same question for a person:
 *
 *   - the value first: what it is, what it's made of, and where those parts
 *     come from — one hop back, so `candidate = base + extension` says what
 *     `base` and `extension` are;
 *   - a one-line summary of how far it reaches;
 *   - the trace as a tree, name and line first, the file written only when it
 *     changes, engine labels turned into plain words;
 *   - every hop's conditions (`only if files.has(candidate)`), and the line of
 *     the `return` a value leaves by rather than the line its function starts;
 *   - a branch already printed in full is pointed back to, not printed again;
 *   - test files folded into a count unless asked for.
 */
import { relative } from "path";
import { readFileSync } from "fs";
import {
    hopSites, joinConditions,
    type Graph, type GraphEdge, type GraphIndex, type GraphNode, type Occurrence, type TraceResult, type TraceStep,
} from "./query";

export type PrettyOptions = {
    direction: "forward" | "backward";
    /** Show hops into test files instead of counting them. */
    tests?: boolean;
    /** ANSI colours. */
    color?: boolean;
};

/** A test file: `*.test.ts`, `*.spec.ts`, or anything under a tests folder. */
export function isTestFile(file: string): boolean {
    return /(^|\/)(tests?|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

type Tree = { step: TraceStep; children: Tree[] };

/** The flat, depth-tagged steps back into a tree. */
function toTree(steps: TraceStep[]): Tree | undefined {
    const stack: Tree[] = [];
    let root: Tree | undefined;
    for (const step of steps) {
        const tree: Tree = { step, children: [] };
        stack.length = step.depth;
        if (step.depth === 0) root = tree;
        else stack[step.depth - 1]?.children.push(tree);
        stack[step.depth] = tree;
    }
    return root;
}

/** Keeps the right-hand side of `const x = …` / `x = …`, the part that says what x is. */
function rightSide(code: string, name: string): string | undefined {
    const escaped = name.replace(/[$]/g, "\\$&");
    const match = code.match(new RegExp(`^(?:export\\s+)?(?:(?:const|let|var)\\s+)?(?:this\\.)?${escaped}\\b[^=]*?=(?!=)\\s*(.+?);?$`));
    return match?.[1];
}

/** `for (const x of xs) {` → `xs`: what a loop variable is one element of. */
function loopSource(code: string): string | undefined {
    return code.match(/^for\s*(?:await\s*)?\(\s*(?:const|let|var)\s+.+?\s+of\s+(.+?)\)\s*\{?\s*$/)?.[1];
}

/** Source files read once each — the graph carries one line per occurrence,
 *  not per declaration. */
const sources = new Map<string, string[] | undefined>();
function sourceLine(file: string, line: number): string | undefined {
    if (!sources.has(file)) {
        try { sources.set(file, readFileSync(file, "utf8").split("\n")); } catch { sources.set(file, undefined); }
    }
    return sources.get(file)?.[line - 1]?.trim();
}

const clip = (text: string, max = 60) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function formatPretty(graph: Graph, index: GraphIndex, result: TraceResult, options: PrettyOptions): string[] {
    const paint = (code: string) => (text: string) => (options.color ? `\x1b[${code}m${text}\x1b[0m` : text);
    const bold = paint("1"), dim = paint("2"), cond = paint("33"), mark = paint("36");
    const rel = (file: string) => relative(graph.root, file);
    const backward = options.direction === "backward";

    const lines: string[] = [];
    const tree = toTree(result.steps);
    if (!tree) return lines;
    const start = tree.step.node;

    /* ---------------------------------------------------------- the value */

    const describe = (node: GraphNode): string => {
        if (node.kind === "param") {
            const owner = index.ownerOf.get(node.id);
            return owner ? `param of ${owner.name}()` : "param";
        }
        return node.kind === "function" ? "function" : node.kind;
    };

    /** What a node is defined as: the right side of its declaration line, or
     *  what a loop variable is one element of. Read from the source, so a
     *  literal (`[".ts", ".tsx"]`), which feeds nothing, still shows. */
    const definition = (node: GraphNode): string | undefined => {
        if (node.kind === "function" || node.kind === "param" || node.kind === "class") return undefined;
        const code = sourceLine(node.file, node.line);
        if (code === undefined) return undefined;
        const rhs = rightSide(code, node.name);
        if (rhs && rhs !== "{" && rhs !== "[") return rhs;
        const loop = loopSource(code);
        return loop ? `one of ${loop}` : undefined;
    };

    /** The source of an edge, as read: `binding.source`, not `binding`. */
    const sourceName = (edge: GraphEdge, node: GraphNode) => {
        const from = edge.occurrences.find((o) => o.from !== undefined)?.from;
        return from !== undefined ? `${node.name}.${from}` : node.name;
    };

    lines.push(`${bold(start.name)}  ${dim(`${describe(start)} · ${rel(start.file)}:${start.line}`)}`);
    const defined = definition(start);
    if (defined) lines.push(`  = ${defined}`);

    // Made from: what feeds the value, and one hop further, what feeds those.
    if (!backward) {
        const parts = (index.incoming.get(start.id) ?? [])
            .map((edge) => ({ edge, node: index.byId.get(edge.source) }))
            .filter((p): p is { edge: GraphEdge; node: GraphNode } => !!p.node && p.node.id !== start.id);
        const shown = parts.filter((p) => options.tests || !isTestFile(p.node.file));
        if (shown.length > 0) {
            lines.push("");
            lines.push(start.kind === "param" ? dim("  passed in as") : dim("  made from"));
            const width = Math.max(...shown.map((p) => sourceName(p.edge, p.node).length));
            for (const { edge, node } of shown.slice(0, 8)) {
                const name = sourceName(edge, node).padEnd(width);
                const place = node.file === start.file ? `:${node.line}` : `${rel(node.file)}:${node.line}`;
                const at = edge.occurrences[0];
                const where = start.kind === "param" && at ? `  at ${at.file === start.file ? "" : rel(at.file)}:${at.line}` : "";
                lines.push(`    ${bold(name)}  ${dim(`${describe(node)}  ${place}`)}${dim(where)}`);
                if (start.kind === "param") continue;
                // One hop further back.
                const feeders = (index.incoming.get(node.id) ?? [])
                    .map((e) => ({ e, n: index.byId.get(e.source) }))
                    .filter((f): f is { e: GraphEdge; n: GraphNode } => !!f.n && f.n.id !== node.id);
                const real = feeders.filter((f) => options.tests || !isTestFile(f.n.file));
                const hidden = feeders.length - real.length;
                const own = definition(node);
                // Where each feeder is declared — and, when there's only one,
                // what it holds: `extension` is one of IMPORT_EXTENSIONS, which is
                // [".ts", ".tsx", …].
                const items = real.slice(0, 4).map(({ e, n }) => {
                    // A parameter: where it's passed in. Anything else: where the source is declared.
                    const site = node.kind === "param" ? e.occurrences[0] ?? n : n;
                    const line = `${site.file === start.file ? "" : rel(site.file)}:${site.line}`;
                    const holds = real.length === 1 ? definition(n) : undefined;
                    return `${sourceName(e, n)} ${dim(line)}${holds ? ` ${dim("=")} ${clip(holds, 50)}` : ""}`;
                });
                if (real.length > 4) items.push(dim(`+${real.length - 4} more`));
                if (hidden > 0) items.push(dim(`+${hidden} in tests`));
                const pad = " ".repeat(width + 6);
                if (own && node.kind !== "param") lines.push(`${pad}${dim("=")} ${clip(own)}`);
                if (items.length > 0) lines.push(`${pad}${dim(node.kind === "param" ? "passed in as" : "from")} ${items.join(dim(" · "))}`);
            }
            if (shown.length > 8) lines.push(dim(`    +${shown.length - 8} more`));
            const hiddenParts = parts.length - shown.length;
            if (hiddenParts > 0) lines.push(dim(`    +${hiddenParts} from tests`));
        }
    }

    /* ----------------------------------------------------------- the tree */

    // Fold test files away, counting what was folded.
    let testHops = 0;
    const prune = (t: Tree) => {
        t.children = t.children.filter((c) => {
            if (options.tests || !isTestFile(c.step.node.file)) return true;
            testHops++;
            return false;
        });
        t.children.forEach(prune);
    };
    prune(tree);

    // Already-shown markers say nothing new in a tree read top to bottom.
    const dropRevisits = (t: Tree) => {
        t.children = t.children.filter((c) => !c.step.revisited || c.step.via?.returned);
        t.children.forEach(dropRevisits);
    };
    dropRevisits(tree);

    // A branch printed twice in full (the same path reached from two places)
    // is printed once and labelled; the second time points back to it.
    const signature = new Map<Tree, string>();
    const sign = (t: Tree): string => {
        const sig = `${t.step.node.id}(${t.children.map(sign).join(",")})`;
        signature.set(t, sig);
        return sig;
    };
    sign(tree);
    const seen = new Map<string, number>();
    for (const [t, sig] of signature) if (t.children.length > 0) seen.set(sig, (seen.get(sig) ?? 0) + 1);
    const labels = new Map<string, string>();
    const printed = new Set<string>();
    const labelFor = (sig: string) => {
        if (!labels.has(sig)) labels.set(sig, String.fromCharCode(65 + (labels.size % 26)));
        return labels.get(sig)!;
    };

    // How far it reaches: distinct places, not hops.
    const places = new Set<string>();
    const files = new Set<string>();
    const count = (t: Tree) => {
        if (t !== tree && t.step.node.kind !== "function") places.add(t.step.node.id);
        files.add(t.step.node.file);
        t.children.forEach(count);
    };
    count(tree);

    lines.push("");
    const heading = backward ? "Where it comes from" : "Where it goes";
    const reach = places.size === 0
        ? "nowhere further"
        : `${places.size} place${places.size === 1 ? "" : "s"} in ${files.size} file${files.size === 1 ? "" : "s"}`;
    lines.push(`${bold(heading)}  ${dim(`· ${reach}${testHops > 0 ? `, +${testHops} in tests (--tests)` : ""}`)}`);

    /** One hop's line: what it is, where, and in what words. */
    const describeHop = (t: Tree, parentFile: string): { text: string; where: string; detail?: string } => {
        const { node, via } = t.step;
        const fileTag = node.file === parentFile ? "" : `${rel(node.file)}`;
        const at = (line: number) => `${fileTag}:${line}`;
        if (via?.returned) {
            const lineList = (via.returned.at ?? []).map((a) => `:${a.line}`).join(" ");
            if (!backward) return { text: `returned by ${bold(`${node.name}()`)}`, where: `${fileTag}${lineList || `:${node.line}`}` };
            return { text: bold(node.name), where: at(node.line), detail: `returned at ${lineList}` };
        }
        const edge = via?.edge;
        const o: Occurrence | undefined = edge?.occurrences[0];
        if (node.kind === "param" && !backward) {
            const owner = index.ownerOf.get(node.id);
            return { text: `into ${bold(`${owner?.name ?? "?"}(${node.name})`)}`, where: at(node.line) };
        }
        if (node.kind === "function") {
            return { text: bold(`${node.name}()`), where: at(node.line), detail: backward ? "its result" : undefined };
        }
        let detail: string | undefined;
        const loop = o && !backward ? loopSource(o.code) : undefined;
        if (loop) detail = `one of ${loop}`;
        else if (o?.change) detail = `= ${o.change}`;
        else if (o?.shape === "contained" && o.into !== undefined) detail = backward ? `holds it in .${o.into}` : `stored in .${o.into}`;
        else if (o?.shape === "part" && o.from !== undefined) detail = backward ? `its .${o.from}` : `= ….${o.from}`;
        if (!detail && o) {
            const rhs = rightSide(o.code, backward ? t.step.node.name : node.name) ?? rightSide(o.code, node.name);
            if (rhs) detail = `= ${rhs}`;
        }
        return { text: bold(node.name), where: at(node.line), detail: detail && clip(detail) };
    };

    /** Conditions worth a line: not already said further up this path, and
     *  only the innermost two — enough to say when, short enough to read. */
    const MAX_SHOWN = 2;
    const render = (t: Tree, prefix: string, last: boolean, parentFile: string, isRoot: boolean, said: Set<string>) => {
        const branch = isRoot ? "" : last ? "└─ " : "├─ ";
        const childPrefix = isRoot ? "" : prefix + (last ? "   " : "│  ");
        const sig = signature.get(t)!;
        const repeated = t.children.length > 0 && (seen.get(sig) ?? 0) > 1;
        const tag = repeated ? mark(` ◆ ${labelFor(sig)}${printed.has(sig) ? ", same as above" : ""}`) : "";

        if (!isRoot) {
            const hop = describeHop(t, parentFile);
            const inferred = t.step.inferred ? dim(" (assumed)") : "";
            const detail = hop.detail ? `  ${dim(hop.detail)}` : "";
            lines.push(`${prefix}${branch}${hop.text}  ${dim(hop.where)}${detail}${inferred}${tag}`);
            const nextSaid = new Set(said);
            for (const site of hopSites(t.step)) {
                const fresh = site.when.filter((c) => !said.has(c)).slice(-MAX_SHOWN);
                site.when.forEach((c) => nextSaid.add(c));
                if (fresh.length === 0) continue;
                const which = t.step.via?.returned && (t.step.via.returned.at?.length ?? 0) > 1 ? `:${site.line} ` : "";
                lines.push(`${childPrefix}${t.children.length > 0 ? "│  " : "   "}${cond(`${which}only if ${joinConditions(fresh)}`)}`);
            }
            said = nextSaid;
        }
        if (repeated && printed.has(sig)) return;
        if (repeated) printed.add(sig);
        t.children.forEach((c, i) => render(c, childPrefix, i === t.children.length - 1, t.step.node.file, false, said));
    };
    // The start is already the header; its hops are the top level.
    if (tree.children.length === 0) lines.push(dim("  (it isn't passed on anywhere vena can see)"));
    tree.children.forEach((c, i) => render(c, "", i === tree.children.length - 1, start.file, false, new Set()));

    if (result.depthLimited) lines.push("", dim("Some paths go further — add --depth 12 to follow them."));
    if (result.truncated) lines.push("", dim(`Stopped at ${result.steps.length} steps — add --max ${result.steps.length * 2} to see the rest.`));
    return lines;
}
