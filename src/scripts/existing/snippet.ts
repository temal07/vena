/**
 * Tool 2, step 2: the code an agent plans to write, turned into the steps it
 * applies to one piece of data — in the same `UseHow` form the graph stores
 * for the project's own code, so the two can be compared step by step.
 *
 *   snippetSteps('email.trim().toLowerCase()', "email")
 *     → [{ name: "email", how: { chain: [".trim()", ".toLowerCase()"], role: "statement" } }]
 *
 * The snippet runs through the engine's ordinary walk, wrapped in a function
 * that declares the data's name, so every read of it resolves and gets its
 * `how` exactly as a read in a project file would. Nothing is executed.
 */
import { parse } from "@typescript-eslint/typescript-estree";
import { collectVariables } from "../engine";
import { DATA_GLOBALS } from "../globals";
import type { Binding, UseHow } from "../types";

/** One step the snippet takes on the data, or on something it flowed into. */
export type SnippetStep = {
    /** The variable read: the data itself, or one the snippet stored it in. */
    name: string;
    /** 1-based line within the snippet. */
    line: number;
    how: UseHow;
    /** The variables the value went through to get here, outermost first;
     *  empty for a read of the data itself. */
    via: string[];
    /** Reached through a call Vena can't see into (`res = await fetch(url)`),
     *  so likely rather than proven — tool 1's `~inferred`. */
    inferred?: boolean;
};

export type SnippetResult = { steps: SnippetStep[]; error?: undefined } | { steps?: undefined; error: string };

/** Names a declaration can have but code can't read by: `export default`. */
const RESERVED = new Set(["default", "this", "super", "new", "class", "function", "return", "delete", "typeof", "void"]);

/** The file name the snippet is walked as. `.tsx` so JSX parses too. */
const SNIPPET_FILE = "/(snippet).tsx";

/**
 * The steps `code` applies to `name`, and to every variable inside the
 * snippet that the value flows into (`const list = raw.split(",")` makes the
 * steps on `list` count too), in source order.
 *
 * `name` may be a data global (`process`): then it is not declared, and its
 * reads are found where the engine keeps globals.
 */
export function snippetSteps(code: string, name: string): SnippetResult {
    const isGlobal = DATA_GLOBALS.includes(name);
    if (!/^[A-Za-z_$][\w$]*$/.test(name) || RESERVED.has(name)) {
        return { error: `The data is named \`${name}\`, which code can't refer to directly. Address it by the name the code uses, e.g. where it's imported or assigned.` };
    }
    // Async, so `await` parses; a function, so `return` does. The snippet
    // starts on line 2, hence `line - 1` below.
    // Agents paste fragments: `...xs.map(f)` from inside an array, `key: v`
    // from inside an object. Each try keeps the code on line 2.
    const open = `async function __snippet__(${isGlobal ? "" : name}) {`;
    const tries = [`${open}\n${code}\n}`, `${open} [\n${code}\n] }`, `${open} ({\n${code}\n}) }`];
    let tree;
    let firstError: Error | undefined;
    for (const wrapped of tries) {
        try {
            tree = parse(wrapped, { loc: true, range: true, jsx: true });
            break;
        } catch (error) {
            firstError ??= error as Error;
        }
    }
    if (!tree) return { error: `The code doesn't parse: ${firstError!.message}` };

    const results = collectVariables(tree as any, SNIPPET_FILE);
    const all: Binding[] = [...results.declarations, ...results.globals.values()];
    const data = isGlobal
        ? results.globals.get(name)
        : all.find((b) => b.kind === "param" && b.name === name && b.line === 1);
    if (!data || data.uses.length === 0) return { error: `The code never reads \`${name}\`.` };

    // Follow the value into the snippet's own variables, breadth first.
    const byStart = new Map(all.map((b) => [b.start, b]));
    const found: { step: SnippetStep; start: number }[] = [];
    const seen = new Set<Binding>([data]);
    const queue: { binding: Binding; via: string[]; inferred: boolean }[] = [{ binding: data, via: [], inferred: false }];
    while (queue.length > 0) {
        const { binding, via, inferred } = queue.shift()!;
        for (const use of binding.uses) {
            if (use.how) {
                const step: SnippetStep = { name: binding.name, line: use.line - 1, how: use.how, via };
                if (inferred) step.inferred = true;
                found.push({ step, start: use.start });
            }
            for (const fed of use.feeds ?? []) {
                const next = byStart.get(fed.start);
                if (!next || seen.has(next) || next.kind === "function") continue;
                seen.add(next);
                queue.push({ binding: next, via: [...via, next.name], inferred: inferred || fed.inferred === true });
            }
        }
    }
    found.sort((a, b) => a.start - b.start);
    return { steps: found.map((f) => f.step) };
}
