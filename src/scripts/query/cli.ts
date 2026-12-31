#!/usr/bin/env bun
/**
 * vena-trace: the command line. Reads a graph.json written by `vena` and
 * prints one trace, in the readable layout at a terminal or the plain one
 * when piped.
 */
import {
    DEFAULT_DEPTH, DEFAULT_MAX, indexGraph,
    type Direction, type Graph, type GraphEdge, type GraphIndex, type GraphNode, type TraceResult,
} from "./graph";
import { matchList, nearestNamed, resolveImported, resolveLine, resolveTarget, where } from "./address";
import { ask, formatStarts, isQuestion, startAddress } from "./ask";
import { traverse } from "./traverse";
import { formatTrace } from "./plain";
import { buildView } from "./view";
import { testArgs, type StepValues } from "../values/run";
import { tmpdir } from "os";
import { join } from "path";

const USAGE =
    "vena-trace — follow one value through a graph built by `vena`.\n" +
    "\n" +
    "Usage: vena-trace <target> [graph.json] [--back] [--strict] [--depth N] [--max N]\n" +
    "                  [--plain | --pretty] [--tests] [--open | --html FILE] [--values]\n" +
    "  <target>      what to trace: an address with its file, file:line:name\n" +
    "                (`compose.ts:38:res`), file:name (`compose.ts:res`) or\n" +
    "                file:line (`compose.ts:38`). Ambiguous input lists the matches\n" +
    "                with addresses you can paste back. A name the file imports\n" +
    "                traces the declaration it comes from. A line that declares\n" +
    "                nothing traces the flow through that line.\n" +
    "                Or a question in plain words, in quotes: name the starting\n" +
    "                value and where it is, not where it goes (\"the 'amount'\n" +
    "                argument of 'Invoice.charge'\"). Lists the values and lines\n" +
    "                that match best, and traces the first when it is clearly\n" +
    "                ahead. A single word is a one-word question.\n" +
    "  [graph.json]  graph to read (default: ./graph.json, written by `vena`)\n" +
    "  --back        where did this value come from? (default: where does it go?)\n" +
    "  --strict      proven edges only — drop flow assumed through unresolved calls\n" +
    `  --depth N     maximum hops (default ${DEFAULT_DEPTH})\n` +
    `  --max N       maximum nodes printed (default ${DEFAULT_MAX})\n` +
    "  --pretty      the readable layout (the default in a terminal)\n" +
    "  --plain       one hop per line, every label spelled out (the default when\n" +
    "                piped, which is how agents read it)\n" +
    "  --tests       show hops into test files (the readable layout folds them)\n" +
    "  --open        show the trace as a flow diagram in your browser\n" +
    "  --html FILE   write that page to FILE instead of opening it\n" +
    "  --values      run the project's tests (bun test) and show the real values\n" +
    "                each step held; with the readable layout or --open\n" +
    "  --run CMD     run a bun command (a server, a script, `bun run dev`) with probes\n" +
    "                on this trace, and show the real values while it ran\n" +
    "  --record      build the app with Vite, with probes on this trace, and record\n" +
    "                real values while you use it (for projects without tests)\n" +
    "\n" +
    "Output marked `~inferred` passed through a call vena could not resolve, so the\n" +
    "hop is assumed rather than proven. `--strict` omits those.\n" +
    "\n" +
    "A hop says what arrives when it isn't the value itself: [part .p] property p\n" +
    "of it, [contained .p] it, stored under property p of an object (or in an\n" +
    "array), [result: f(x)] the result of calling it, [computed: x.trim()]\n" +
    "something new computed from it — with the expression that computes it. A\n" +
    "value stored under one property only continues through reads of that\n" +
    "property, or with the whole object.";

/** Flags carry a value or they don't; one set can't drive both cases. */
const BOOL_FLAGS = new Set(["--back", "-b", "--strict", "-s", "--plain", "--pretty", "--tests", "--open", "--values", "--record"]);
const VALUE_FLAGS = new Set(["--depth", "-d", "--max", "-m", "--html", "--run"]);

export type ParsedArgs = {
    positionals: string[];
    direction: Direction;
    maxDepth: number;
    maxNodes: number;
    strict: boolean;
    /** Readable layout or the plain one; undefined means decide by terminal. */
    pretty?: boolean;
    tests: boolean;
    /** Show the trace as a page in the browser. */
    open: boolean;
    /** Run the tests and show what values went by. */
    values: boolean;
    /** Record values while the app runs (Vite), rather than from tests. */
    record: boolean;
    /** Run this command with probes, and show the values it produced. */
    run?: string;
    /** Write the page here instead (and don't open it). */
    html?: string;
};

/**
 * Sort argv into flags and positionals in a single pass. A flag is recognised by
 * its leading `-`, never by its index, so `--back` works whether or not a graph
 * path is given and whichever side of the target it lands on. Value-taking flags
 * consume the following item and skip past it.
 */
export function parseArgs(argv: string[]): ParsedArgs {
    const positionals: string[] = [];
    let direction: Direction = "forward";
    let maxDepth = DEFAULT_DEPTH;
    let maxNodes = DEFAULT_MAX;
    let strict = false;
    let pretty: boolean | undefined;
    let tests = false;
    let open = false;
    let values = false;
    let record = false;
    let run: string | undefined;
    let html: string | undefined;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;
        // push positionals into a separate list to avoid them from flags and numbers
        if (!arg.startsWith("-")) {
            positionals.push(arg);
            continue;
        }

        if (BOOL_FLAGS.has(arg)) {
            if (arg === "--back" || arg === "-b") direction = "backward";
            else if (arg === "--plain") pretty = false;
            else if (arg === "--pretty") pretty = true;
            else if (arg === "--tests") tests = true;
            else if (arg === "--open") open = true;
            else if (arg === "--values") values = true;
            else if (arg === "--record") record = true;
            else strict = true;
            continue;
        }

        if (!VALUE_FLAGS.has(arg)) throw new Error(`unknown option ${arg}`);

        // Read the value before advancing, and reject anything that isn't a
        // positive integer — otherwise `--depth --back` silently eats the next
        // flag and `--depth` alone silently means NaN.
        const raw = argv[i + 1];
        if (arg === "--html") {
            if (raw === undefined || raw.startsWith("-")) throw new Error("--html needs a file path");
            html = raw;
            i++;
            continue;
        }
        if (arg === "--run") {
            if (raw === undefined || raw.trim() === "") throw new Error('--run needs a command, e.g. --run "bun src/server.ts"');
            run = raw;
            i++;
            continue;
        }
        if (raw === undefined) throw new Error(`${arg} needs a number`);
        if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${arg} needs a positive integer, got ${raw}`);
        if (arg === "--depth" || arg === "-d") maxDepth = Number(raw);
        else maxNodes = Number(raw);
        i++;
    }

    if (open && html !== undefined) throw new Error("use --open or --html FILE, not both");
    return { positionals, direction, maxDepth, maxNodes, strict, pretty, tests, open, html, values, record, run };
}

/** The test command `--values` runs, as you'd type it. */
const testCommand = (root: string) => `bun ${testArgs(root).join(" ")}`;

/** Hand a file to whatever opens files on this system. */
function openInBrowser(path: string): void {
    const command = process.platform === "darwin" ? ["open", path]
        : process.platform === "win32" ? ["cmd", "/c", "start", "", path]
        : ["xdg-open", path];
    Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }).unref();
}

/**
 * A line that declares nothing: what flows through it, and the values to
 * trace from — where it sends them, or going back, what it reads.
 */
function lineStarts(
    graph: Graph, address: string, line: { through: GraphEdge[]; used: GraphNode[] }, backward: boolean, strict: boolean,
): { header: string[]; from: GraphNode[] } {
    if (line.through.length === 0) {
        return { header: [`vena-trace: nothing is declared on ${address} and nothing flows through it; tracing the values it reads:`], from: line.used };
    }
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const through = strict ? line.through.filter((edge) => !edge.inferred) : line.through;
    const header = [`vena-trace: nothing is declared on ${address}; it carries ${through.length} flow(s):`];
    for (const edge of through) {
        const source = byId.get(edge.source)!;
        const dest = byId.get(edge.target)!;
        header.push(`  ${source.name} (${where(graph, source)}) -> ${dest.name} (${where(graph, dest)})${edge.inferred ? " ~inferred" : ""}`);
    }
    // Forward from where the line sends values; backward from what it reads.
    const from = [...new Map(through.map((edge) => {
        const node = byId.get(backward ? edge.source : edge.target)!;
        return [node.id, node] as const;
    })).values()];
    return { header, from };
}

/** Agents' tools cut long output (Claude Code at about 30 KB); a question's answer stops well before. */
const ASK_MAX_CHARS = 20_000;

/** The lines up to `ASK_MAX_CHARS`, then how to get the rest. */
function capped(lines: string[], rerun: string): string[] {
    const kept: string[] = [];
    let size = 0;
    for (const line of lines) {
        if (size + line.length + 1 > ASK_MAX_CHARS) {
            kept.push(`vena-trace: cut here to stay short. For the whole trace: ${rerun}`);
            break;
        }
        kept.push(line);
        size += line.length + 1;
    }
    return kept;
}

/**
 * Answers one target or question on a graph, a line at a time through `print`.
 * Returns the exit code. The command line calls it with the graph it read;
 * a live graph calls it with the one it holds. `graphPath` is only what the
 * output calls the graph.
 */
export async function runTrace(
    graph: Graph, index: GraphIndex, graphPath: string, target: string, args: ParsedArgs, print: (line: string) => void,
): Promise<number> {
    // Anything that isn't an address — it has a space, or names no file — is a question.
    const question = isQuestion(target);
    const starts = question ? [] : resolveTarget(graph, target);
    // A person at a terminal gets the readable layout; anything reading a pipe
    // (an agent, a script) gets the plain one it was built against.
    const pretty = args.pretty ?? process.stdout.isTTY === true;
    const { formatPretty } = pretty ? await import("./pretty") : { formatPretty: undefined };
    const color = pretty && !process.env.NO_COLOR;
    /** `--values`: run the tests with probes on this trace's steps.
     *  `--record`: build the app with them and record while it's used. */
    const valuesFor = async (result: TraceResult): Promise<Map<string, StepValues> | undefined> => {
        if (!args.values && !args.record && args.run === undefined) return undefined;
        const view = buildView(graph, index, result, { direction: args.direction, tests: args.tests });
        if (!view) return undefined;
        if (args.run !== undefined) {
            const { runCommand } = await import("../values/command");
            print(`vena-trace: running ${"`"}${args.run}${"`"} with probes on this trace. Its output follows.`);
            print("");
            const run = await runCommand(view, graph.root, args.run, {
                wait: async () => {
                    print("vena-trace: use it now (send requests, click around). Press Enter here when you're done.");
                    for await (const _ of console) break;
                },
            });
            const seen = [...run.byStep.values()].filter((v) => v.kind === "recorded").length;
            print("");
            if (run.error) print(`vena-trace: no values: ${run.error}`);
            else print(`vena-trace: ${seen} of ${run.byStep.size} watched steps ran ${run.finished ? "before the command finished" : "while it ran"} (${run.events.length} values recorded, ${(run.ms / 1000).toFixed(1)}s).`);
            print("");
            return run.byStep;
        }
        if (args.record) {
            const { recordValues } = await import("../values/record");
            print("vena-trace: building the app with probes on this trace…");
            const run = await recordValues(view, graph.root, {
                wait: async (instructions) => {
                    print("");
                    for (const line of instructions) print(line);
                    print("");
                    process.stdout.write("Press Enter here when you're done. ");
                    for await (const _ of console) break;
                    print("");
                },
            });
            const seen = [...run.byStep.values()].filter((v) => v.kind === "recorded").length;
            if (run.error) print(`vena-trace: no values: ${run.error}`);
            else print(`vena-trace: ${seen} of ${run.byStep.size} watched steps ran while you used the app (${run.events.length} values recorded).`);
            print("");
            return run.byStep;
        }
        const { collectValues } = await import("../values/run");
        print(`vena-trace: running ${"`"}${testCommand(graph.root)}${"`"} to see real values…`);
        const run = await collectValues(view, graph.root);
        const ran = [...run.byStep.values()].filter((v) => v.kind === "recorded").length;
        const tests = run.tests ? `${run.tests}, ` : "";
        if (run.error) print(`vena-trace: no values: ${run.error}`);
        else print(`vena-trace: ${ran} of ${run.byStep.size} watched steps ran in the tests (${tests}${(run.ms / 1000).toFixed(1)}s).`);
        print("");
        return run.byStep;
    };
    if ((args.values || args.record || args.run !== undefined) && !pretty && !args.open && args.html === undefined) {
        print("vena-trace: --values and --record show in the readable layout (--pretty) or the page (--open); ignoring them here.");
    }
    const render = async (result: TraceResult) => formatPretty
        ? formatPretty(graph, index, result, { direction: args.direction, tests: args.tests, color, values: await valuesFor(result), valuesSource: args.record || args.run !== undefined ? "app" : "tests" })
        : formatTrace(graph, result);
    const options = {
        direction: args.direction,
        maxDepth: args.maxDepth,
        maxNodes: args.maxNodes,
        strict: args.strict,
    };
    /** `--open` / `--html`: the trace as a page instead of text. */
    const page = args.open || args.html !== undefined
        ? async (result: TraceResult, address: string) => {
            const { formatHtml } = await import("./html");
            const html = formatHtml(graph, index, result, { direction: args.direction, tests: args.tests, target: address, values: await valuesFor(result), valuesSource: args.record || args.run !== undefined ? "app" : "tests" });
            const out = args.html ?? join(tmpdir(), "vena-trace", `${address.replace(/[^\w.-]+/g, "_")}${args.direction === "backward" ? "_back" : ""}.html`);
            await Bun.write(out, html);
            if (args.html !== undefined) {
                print(`vena-trace: wrote ${out}`);
                return;
            }
            openInBrowser(out);
            print(`vena-trace: opened ${out}`);
        }
        : undefined;

    // A question in plain words: the best starts, and the first traced when it
    // is clearly ahead. Otherwise the list alone, so a wrong guess isn't traced.
    if (question) {
        const asked = ask(graph, index, target, { direction: args.direction, tests: args.tests });
        if (asked.starts.length === 0) {
            print(`vena-trace: nothing in ${graphPath} matches "${target}". Use words, names or strings from the code, or an address: file:line:name, file:name, file:line, or global:process for a global such as process.env.`);
            return 1;
        }
        const flags = [...(args.direction === "backward" ? ["--back"] : []), ...(args.strict ? ["--strict"] : [])];
        const out = formatStarts(graph, target, asked, { graphPath, flags });
        if (!asked.clear) {
            out.push("", "vena-trace: no clear best match, so nothing is traced yet. Run the command under the one you mean before reading code: its trace follows the value across files.");
            for (const line of out) print(line);
            return 0;
        }
        const best = asked.starts[0]!;
        const address = startAddress(graph, best);
        out.push("", "vena-trace: tracing 1, the clear best match. To trace another, run the command under it.");
        let from = best.node ? [best.node] : [];
        if (!best.node) {
            const line = resolveLine(graph, address);
            if (line) {
                const carried = lineStarts(graph, address, line, args.direction === "backward", args.strict);
                out.push(...carried.header);
                from = carried.from;
            }
        }
        if (page && from[0]) {
            for (const line of out) print(line);
            await page(traverse(graph, index, from[0], options), `${where(graph, from[0])}:${from[0].name}`);
            return 0;
        }
        for (const start of from) {
            const result = traverse(graph, index, start, options);
            out.push("", ...(pretty ? await render(result) : formatTrace(graph, result, { concise: true })));
        }
        for (const line of capped(out, ["vena-trace", address, graphPath, ...flags].join(" "))) print(line);
        return 0;
    }

    // A name the file imports rather than declares: trace the declaration it
    // comes from. Several (a file spec matching more than one file) list below.
    if (starts.length === 0) {
        const imported = resolveImported(graph, target).map(({ node }) => node);
        if (imported.length === 1) {
            print(`vena-trace: ${target} is imported; tracing its declaration, ${where(graph, imported[0]!)}:${imported[0]!.name}.`);
            print("");
        }
        starts.push(...imported);
    }

    // `file:line:name` with the line a little off: the name decides.
    if (starts.length === 0) {
        const nearest = nearestNamed(graph, target);
        if (nearest) {
            print(`vena-trace: no ${target}; tracing ${where(graph, nearest)}:${nearest.name}, the nearest \`${nearest.name}\` in that file.`);
            print("");
            starts.push(nearest);
        }
    }

    if (starts.length === 0) {
        // Nothing is declared on that line: trace what the line does instead.
        const line = resolveLine(graph, target);
        if (!line) {
            print(`vena-trace: nothing matching ${target} in ${graphPath}`);
            return 1;
        }
        const { header, from } = lineStarts(graph, target, line, args.direction === "backward", args.strict);
        for (const text of header) print(text);
        if (page && from[0]) {
            if (from.length > 1) print(`vena-trace: showing the first; the page shows one trace at a time.`);
            await page(traverse(graph, index, from[0], options), `${where(graph, from[0])}:${from[0].name}`);
            return 0;
        }
        for (const start of from) {
            print("");
            for (const text of await render(traverse(graph, index, start, options))) print(text);
        }
        return 0;
    }

    if (starts.length > 1) {
        // Every line here is a valid target, which is the point: the ambiguity
        // message hands back addresses that can be pasted straight into a rerun.
        print(`vena-trace: ${starts.length} declarations match ${target}; tracing the first.`);
        print(`vena-trace: re-run with one of these to pick another:`);
        for (const line of matchList(graph, starts)) print(line);
        print("");
    }

    const result = traverse(graph, index, starts[0]!, options);

    if (page) {
        await page(result, `${where(graph, starts[0]!)}:${starts[0]!.name}`);
        return 0;
    }
    for (const line of await render(result)) print(line);
    return 0;
}

async function main(): Promise<void> {
    // Before parseArgs, so help is a success rather than an "unknown option"
    // error on stderr with exit 1.
    if (Bun.argv.includes("--help") || Bun.argv.includes("-h")) {
        console.log(USAGE);
        process.exit(0);
    }

    let args: ParsedArgs;
    try {
        args = parseArgs(Bun.argv.slice(2));
    } catch (error) {
        console.error(`vena-trace: ${(error as Error).message}\n${USAGE}`);
        process.exit(1);
    }

    const target = args.positionals[0];
    const graphPath = args.positionals[1] ?? "graph.json";

    if (!target) {
        console.error(USAGE);
        process.exit(1);
    }

    const file = Bun.file(graphPath);
    if (!(await file.exists())) {
        console.error(`vena-trace: no graph at ${graphPath} — run \`vena\` first`);
        process.exit(1);
    }

    const graph: Graph = await file.json();

    if (!Array.isArray(graph.edges)) {
        console.error(`vena-trace: ${graphPath} has no edges — it predates the current flow.ts output; regenerate it`);
        process.exit(1);
    }

    const code = await runTrace(graph, indexGraph(graph), graphPath, target, args, (line) => console.log(line));
    if (code !== 0) process.exit(code);
}

if (import.meta.main) await main();
