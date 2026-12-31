/**
 * The question and tool instructions every agent gets, shared by run.ts (Claude
 * Code) and run-open.ts (open models through OpenCode), so both are asked the
 * same thing in the same words.
 */
import { graphPath, type Question } from "./lib";

export const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    locations: {
      type: "array",
      items: { type: "string", description: "Repo-relative `path/to/file.ts:line`" },
    },
    explanation: { type: "string" },
  },
  required: ["locations", "explanation"],
  additionalProperties: false,
};

export function prompt(q: Question): string {
  const ask = q.direction === "back"
    ? "every place this value can come from (trace it backwards to its sources)"
    : "every place this value can end up (trace it forwards to where it is used)";
  return [
    `You are answering a data-flow question about the TypeScript repository in the current directory.`,
    ``,
    `Question: ${q.question}`,
    ...(q.target ? [`Starting point: ${q.target}`] : []),
    ``,
    `Find ${ask}. Follow the value across functions and files, including through function`,
    `arguments, parameters, return values and assignments. Do not modify any files.`,
    ``,
    `Unless the question says otherwise, report each step as a repo-relative \`file:line\`, using`,
    `the line where the variable, parameter, field or function that holds the value is declared.`,
    q.target
      ? `Do not include the starting point. List only locations you have evidence for.`
      : `You may include the location of the starting value. List only locations you have evidence for.`,
  ].join("\n");
}

export function venaSystemPrompt(repo: string): string {
  return [
    `A static data-flow tool, vena-trace, is available through Bash. Its graph was built from this repository:`,
    `  vena-trace <target> ${graphPath(repo)} [--back] [--strict] [--depth N] [--max N]`,
    `<target> is \`file:line\` (e.g. src/a.ts:38), \`file:name\` (e.g. src/a.ts:res), or a bare name, which lists`,
    `matching addresses when it is ambiguous. A \`file:line\` that declares nothing traces the flow through that`,
    `line instead. Forward (default) shows where a value ends up; --back shows where`,
    `it came from. Hops marked ~inferred passed through a call Vena could not resolve, so they are assumed, not`,
    `proven; --strict drops them. Run each vena-trace call as its own command: shell loops are blocked.`,
    `A hop's label says what arrives when it isn't the value itself: [part .p] property p of it, [contained .p]`,
    `it stored under property p, [result: …] a call's result, [computed: …] something computed from it.`,
    ``,
    `For this task, find the starting value, then run vena-trace on it before tracing by hand. Use its trace as`,
    `your map, and check it against the code: Vena can miss flow through object fields, storage, message`,
    `passing and dynamic calls, and can include hops that don't really happen.`,
  ].join("\n");
}
