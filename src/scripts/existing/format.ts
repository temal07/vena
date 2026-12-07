/**
 * Tool 2, step 5: the answer as the agent reads it.
 *
 *   Already done to this data (1):
 *     src/lib/auth.ts:29  in isAdminEmail(email)  matches 3 of 3 steps
 *       steps: .split(",") → .map(fn) → defaulted ?? _
 *       > const adminEmails = envVar?.split(",").map((e) => e.trim()) ?? [];
 *
 *   Helpers doing these steps to other data: none.
 *
 *   Checked 114 files. Steps in your code through calls Vena can't see into: 0.
 *
 * One line of real code per match, so the agent needn't open the file; the
 * coverage line last, because an agent that can't tell how complete an
 * answer is checks it again with grep; and an explicit "nothing", so it can
 * stop looking.
 */
import { readFileSync } from "fs";
import { join } from "path";
import type { Graph } from "../query";
import type { ExistingAnswer, Match } from "./match";

/** Longest line of code shown. */
const MAX_CODE = 120;

export function formatExisting(graph: Graph, answer: ExistingAnswer): string {
    if ("error" in answer) return answer.error;

    const sources = new Map<string, string[] | undefined>();
    const codeAt = (file: string, line: number): string | undefined => {
        if (!sources.has(file)) {
            try { sources.set(file, readFileSync(join(graph.root, file), "utf8").split("\n")); } catch { sources.set(file, undefined); }
        }
        const text = sources.get(file)?.[line - 1]?.trim();
        if (!text) return undefined;
        return text.length <= MAX_CODE ? text : `${text.slice(0, MAX_CODE - 1)}…`;
    };

    const show = (m: Match): string[] => {
        const place = m.lines[0] === m.lines[1] ? `${m.file}:${m.lines[0]}` : `${m.file}:${m.lines[0]}-${m.lines[1]}`;
        const where = m.fn ? `in ${m.fn.name}(${m.fn.params.join(", ")})` : "at the top level";
        const out = [`  ${place}  ${where}  matches ${m.matched} of ${m.total} steps`, `    steps: ${m.ops.join(" → ")}`];
        const code = codeAt(m.file, m.at);
        if (code) out.push(`    > ${code}`);
        return out;
    };

    const files = new Set(graph.nodes.filter((n) => n.kind !== "global").map((n) => n.file)).size;
    const coverage = `Checked ${files} files. Steps in your code through calls Vena can't see into: ${answer.inferredSteps}.`;

    if (answer.strong.length === 0 && answer.weak.length === 0) {
        return [
            `Nothing in the project already does these steps to this data (${answer.total} step${answer.total === 1 ? "" : "s"} compared).`,
            "",
            coverage,
        ].join("\n");
    }

    const lines: string[] = [];
    const section = (title: string, matches: Match[], extra: number) => {
        if (matches.length === 0) {
            lines.push(`${title}: none.`);
            return;
        }
        lines.push(`${title} (${matches.length + extra}):`);
        for (const m of matches) lines.push(...show(m));
        if (extra > 0) lines.push(`  …and ${extra} more with fewer matching steps.`);
    };
    section("Already done to this data", answer.strong, answer.more.strong);
    lines.push("");
    section("Helpers doing these steps to other data", answer.weak, answer.more.weak);
    lines.push("", coverage);
    return lines.join("\n");
}
