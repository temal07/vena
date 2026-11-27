/**
 * pretty.ts — the trace laid out for a person reading it in a terminal.
 *
 * The plain format (formatTrace in plain.ts) is what agents read, and the
 * benchmark was tuned against it, so it stays as it is. This one draws the
 * view.ts answer — what the value is, what it's made of, where it goes and
 * when — as text: a tree with the file written only when it changes,
 * conditions on their own coloured line, and repeated branches pointed back to.
 */
import type { Graph, GraphIndex, TraceResult } from "./graph";
import { joinConditions } from "./conditions";
import { buildView, isTestFile, type Hop } from "./view";
import type { StepValues } from "../values/run";
import { sampleLine, type ValuesSource } from "../values/display";

export { isTestFile };

export type PrettyOptions = {
    direction: "forward" | "backward";
    /** Show hops into test files instead of counting them. */
    tests?: boolean;
    /** ANSI colours. */
    color?: boolean;
    /** Real values from a test run, by step (see values/run.ts). */
    values?: Map<string, StepValues>;
    /** Where those values came from (tests by default). */
    valuesSource?: ValuesSource;
};

const clip = (text: string, max = 60) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function formatPretty(graph: Graph, index: GraphIndex, result: TraceResult, options: PrettyOptions): string[] {
    const paint = (code: string) => (text: string) => (options.color ? `\x1b[${code}m${text}\x1b[0m` : text);
    const bold = paint("1"), dim = paint("2"), cond = paint("33"), mark = paint("36"), seen = paint("32");
    /** The values line for a step, when there are values to say. */
    const valuesOf = (step: string): string | undefined => {
        const values = options.values?.get(step);
        if (!values) return undefined;
        const line = sampleLine(values, 90, options.valuesSource);
        if (!line) return undefined;
        if (values.kind !== "recorded") return dim(line);
        return seen(line) + (values.count > 1 ? dim(` · ${values.count} times`) : "");
    };

    const lines: string[] = [];
    const view = buildView(graph, index, result, options);
    if (!view) return lines;

    lines.push(`${bold(view.start.name)}  ${dim(`${view.startDescribe} · ${view.startPlace}`)}`);
    if (view.definition) lines.push(`  = ${view.definition}`);
    const startValues = valuesOf("start");
    if (startValues) lines.push(`  ${startValues}`);

    if (view.madeFrom) {
        const { parts } = view.madeFrom;
        lines.push("");
        lines.push(dim(`  ${view.madeFrom.heading}`));
        const width = Math.max(...parts.map((p) => p.name.length));
        parts.forEach((part, i) => {
            const where = part.at !== undefined ? `  at ${part.at}` : "";
            lines.push(`    ${bold(part.name.padEnd(width))}  ${dim(`${part.describe}  ${part.place}`)}${dim(where)}`);
            const partValues = valuesOf(`part:${i}`);
            if (view.start.kind === "param") {
                if (partValues) lines.push(`${" ".repeat(width + 6)}${partValues}`);
                return;
            }
            const items = part.feeders.map((f) => `${f.name} ${dim(f.line)}${f.holds ? ` ${dim("=")} ${clip(f.holds, 50)}` : ""}`);
            if (part.moreFeeders > 0) items.push(dim(`+${part.moreFeeders} more`));
            if (part.feedersInTests > 0) items.push(dim(`+${part.feedersInTests} in tests`));
            const pad = " ".repeat(width + 6);
            if (part.own) lines.push(`${pad}${dim("=")} ${clip(part.own)}`);
            if (items.length > 0) lines.push(`${pad}${dim(part.feedersLabel)} ${items.join(dim(" · "))}`);
            if (partValues) lines.push(`${pad}${partValues}`);
        });
        if (view.madeFrom.more > 0) lines.push(dim(`    +${view.madeFrom.more} more`));
        if (view.madeFrom.inTests > 0) lines.push(dim(`    +${view.madeFrom.inTests} from tests`));
    }

    lines.push("");
    lines.push(`${bold(view.heading)}  ${dim(`· ${view.reach}${view.testHops > 0 ? `, +${view.testHops} in tests (--tests)` : ""}`)}`);

    const render = (hop: Hop, prefix: string, last: boolean) => {
        const branch = last ? "└─ " : "├─ ";
        const childPrefix = prefix + (last ? "   " : "│  ");
        const tag = hop.repeat ? mark(` ◆ ${hop.repeat.label}${hop.repeat.again ? ", same as above" : ""}`) : "";
        const text = hop.lead ? `${hop.lead} ${bold(hop.name)}` : bold(hop.name);
        const shown = hop.detail && (hop.returned ? hop.detail : clip(hop.detail));
        const detail = shown ? `  ${dim(shown)}` : "";
        const inferred = hop.inferred ? dim(" (assumed)") : "";
        lines.push(`${prefix}${branch}${text}  ${dim(hop.where)}${detail}${inferred}${tag}`);
        for (const c of hop.conditions) {
            lines.push(`${childPrefix}${hop.hasChildren ? "│  " : "   "}${cond(`${c.which}only if ${joinConditions(c.when)}`)}`);
        }
        const hopValues = valuesOf(hop.key);
        if (hopValues) lines.push(`${childPrefix}${hop.hasChildren ? "│  " : "   "}${hopValues}`);
        hop.children.forEach((c, i) => render(c, childPrefix, i === hop.children.length - 1));
    };
    if (view.hops.length === 0) lines.push(dim("  (it isn't passed on anywhere vena can see)"));
    view.hops.forEach((h, i) => render(h, "", i === view.hops.length - 1));

    if (view.depthLimited) lines.push("", dim("Some paths go further — add --depth 12 to follow them."));
    if (view.truncated) lines.push("", dim(`Stopped at ${view.stepCount} steps — add --max ${view.stepCount * 2} to see the rest.`));
    return lines;
}
