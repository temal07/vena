/**
 * Tool 2: "Does anything already do this to this data?"
 *
 * Takes the data (an address, as tool 1 does) and the code the agent plans to
 * write, and answers with the places in the project that already do those
 * steps to that data, and the small helpers that do them to other data. See
 * existing/ for the steps: snippet, origins, match, format.
 *
 * Addresses work as in tool 1, except that one line declaring nothing can't
 * name the data on its own: the agent is asked for file:line:name instead.
 */
import { findExisting } from "../existing/match";
import { formatExisting } from "../existing/format";
import type { DataIndex } from "../existing/origins";
import { addressProblem, matchList, nearestNamed, resolveImported, resolveTarget, where } from "../query/address";
import type { Graph, GraphIndex } from "../query/graph";

export type ExistingAnswer = { text: string; isError?: boolean };

export function existing(graph: Graph, index: GraphIndex, data: DataIndex, target: string, code: string): ExistingAnswer {
    const problem = addressProblem(target);
    if (problem) return { text: problem, isError: true };

    const matches = resolveTarget(graph, target);
    if (matches.length > 1) {
        return {
            text: `${matches.length} declarations match ${target}. Call again with one of these addresses:\n` +
                matchList(graph, matches).join("\n"),
        };
    }

    let node = matches[0];
    let note = "";
    let nameInCode: string | undefined;
    if (!node) {
        // A name the file imports: the data is the declaration it comes from.
        const imported = resolveImported(graph, target);
        if (imported.length === 1) {
            node = imported[0]!.node;
            nameInCode = imported[0]!.local;
            note = `${nameInCode} is imported in that file; using its declaration, ${where(graph, node)}:${node.name}.\n\n`;
        }
    }
    if (!node) {
        // `file:line:name` with the line a little off: the name decides.
        node = nearestNamed(graph, target);
        if (!node) {
            return {
                text: `Nothing matches ${target}. Name the data as file:line:name (e.g. src/user.ts:42:email), ` +
                    "file:name, or global:process for an environment variable or other global.",
                isError: true,
            };
        }
        note = `No ${target}; used ${where(graph, node)}:${node.name}, the nearest \`${node.name}\` in that file.\n\n`;
    }

    const answer = findExisting(graph, index, data, node, code, nameInCode);
    if ("error" in answer) return { text: answer.error, isError: true };
    return { text: note + formatExisting(graph, answer) };
}
