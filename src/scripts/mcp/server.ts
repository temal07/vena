#!/usr/bin/env bun
/**
 * vena-mcp: Vena as two MCP tools, vena_find (a question in plain words) and
 * vena_trace (an address). Each returns vena-trace's plain output, with
 * mentions of the shell command renamed to the tools. The graph is either a
 * file, read by the vena-trace CLI next to this file, or with --live the
 * folder's live graph, which keeps up with edits (see ../live). Speaks MCP's
 * JSON-RPC over stdin/stdout, one message per line, and needs no MCP library.
 *
 *   vena-mcp [graph.json]      (default: ./graph.json, written by `vena`)
 *   vena-mcp --live [folder]   (default: the current folder; no graph.json needed)
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { askLive } from "../live/client";
import { LIVE_GRAPH } from "../live/server";
import { DEFAULT_DEPTH, DEFAULT_MAX } from "../query/graph";

const USAGE = "usage: vena-mcp [graph.json]  (default: ./graph.json; build one with `vena` first)\n" +
  "       vena-mcp --live [folder]  (default: the current folder; the graph keeps up with edits)";

if (process.argv.includes("--help") || process.argv.includes("-h")) { console.log(USAGE); process.exit(0); }
/** The folder whose live graph to ask, with --live. */
const LIVE = process.argv[2] === "--live" ? resolve(process.argv[3] ?? ".") : undefined;
if (LIVE && !(existsSync(LIVE) && statSync(LIVE).isDirectory())) { console.error(`vena-mcp: no folder at ${LIVE}\n${USAGE}`); process.exit(1); }
const GRAPH = LIVE ? LIVE_GRAPH : resolve(process.argv[2] ?? "graph.json");
if (!LIVE && !existsSync(GRAPH)) { console.error(`vena-mcp: no graph at ${GRAPH}\n${USAGE}`); process.exit(1); }
const CLI = resolve(import.meta.dir, "../query/cli.ts");

/** Optional arguments both tools take, passed to the CLI's flags of the same names. */
const OPTIONS = {
  back: { type: "boolean", description: "true: where the value comes from. Default: where it goes." },
  depth: { type: "integer", minimum: 1, description: `Most hops to follow (default ${DEFAULT_DEPTH}). Raise it when the trace says branches stopped at the depth limit.` },
  max: { type: "integer", minimum: 1, description: `Most steps to print (default ${DEFAULT_MAX}). Raise it when the trace says it was truncated.` },
  tests: { type: "boolean", description: "true: show steps into test files instead of folding them into a count." },
};

const TOOLS = [
  {
    name: "vena_find",
    description: [
      "Finds where a value starts, from a question in plain words, using a static data-flow graph of this repository.",
      "Name the value and where it is (code names in single quotes), and leave out where it goes,",
      `e.g. "the 'amount' argument of 'Invoice.charge'". Returns the values and lines that match best, each with its`,
      "address, and traces the first when it is clearly ahead. Set back to true to ask where a value comes from.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The starting value in plain words: what it is and where it is." },
        ...OPTIONS,
      },
      required: ["question"],
    },
  },
  {
    name: "vena_trace",
    description: [
      "Traces a value through this repository's static data-flow graph: every place it flows to, across files",
      "(or with back true, every place it comes from). Give its address: file:line:name (e.g. src/a.ts:38:res),",
      "file:name, or file:line. Use it whenever you know where the value starts, from vena_find's list or from",
      "reading the code. Hops marked ~inferred passed through a call Vena could not resolve.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "file:line:name, file:name or file:line" },
        ...OPTIONS,
      },
      required: ["address"],
    },
  },
];

/** A trace that takes longer than this is stopped, so one call can't hold up the rest. */
const TIMEOUT_MS = 120_000;

/** The CLI's flags for a call's optional arguments. Numbers that aren't whole and positive are left out. */
function flagsOf(args: Record<string, unknown>): string[] {
  const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0;
  return [
    ...(args.back === true ? ["--back"] : []),
    ...(count(args.depth) ? ["--depth", String(args.depth)] : []),
    ...(count(args.max) ? ["--max", String(args.max)] : []),
    ...(args.tests === true ? ["--tests"] : []),
  ];
}

/** What vena-trace says about a target, worded for the tools instead of the shell command. */
async function run(target: string, flags: string[]): Promise<{ text: string; failed: boolean }> {
  if (LIVE) {
    try {
      const { text, failed } = await askLive(LIVE, { target, flags }, TIMEOUT_MS);
      return { text: worded(text), failed };
    } catch (error) {
      return { text: `vena: ${(error as Error).message}`, failed: true };
    }
  }
  const out = Bun.spawnSync([process.execPath, CLI, target, GRAPH, "--plain", ...flags], { env: { ...process.env, NO_COLOR: "1" }, timeout: TIMEOUT_MS });
  if (out.exitedDueToTimeout) return { text: `vena: the trace took over ${TIMEOUT_MS / 1000} s and was stopped. Try a lower depth or max.`, failed: true };
  return { text: worded(`${out.stdout.toString()}${out.stderr.toString()}`), failed: out.exitCode !== 0 };
}

function worded(raw: string): string {
  // The CLI writes a path with a space in quotes in some lines and bare in others.
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const graph = `(?:${escape(GRAPH)}|${escape(JSON.stringify(GRAPH))})`;
  return raw
    .replace(new RegExp(`→ vena-trace (\\S+) ${graph}((?: --\\w+)*)`, "g"), (_, address: string, flags: string) =>
      `→ vena_trace address: ${address}${flags.includes("--back") ? ", back: true" : ""}`)
    .replace(/Run the command under the one you mean/g, "Call vena_trace with the address under the one you mean")
    .replace(/To trace another, run the command under it\./g, "To trace another, call vena_trace with its address.")
    .replace(new RegExp(`For the whole trace: vena-trace (\\S+) ${graph}((?: --\\w+)*)`, "g"), (_, address: string, flags: string) =>
      `For the whole trace: vena_trace address: ${address}${flags.includes("--back") ? ", back: true" : ""}`)
    .replace(/raise it with --(depth|max) N/g, "raise it with $1: N")
    .replace(/^vena-trace: /gm, "vena: ")
    .replaceAll(LIVE_GRAPH, "the live graph");
}

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id: unknown, result: object) => send({ jsonrpc: "2.0", id, result });

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline: number;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message: any;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message;
    if (id === undefined) continue; // a notification, such as notifications/initialized
    if (method === "initialize") {
      reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "vena", version: "0.1.0" } });
    } else if (method === "tools/list") {
      reply(id, { tools: TOOLS });
    } else if (method === "tools/call") {
      const args = params?.arguments ?? {};
      if (params?.name !== "vena_find" && params?.name !== "vena_trace") {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
        continue;
      }
      const what = params.name === "vena_trace" ? "an address" : "a question";
      const target = String((params.name === "vena_trace" ? args.address : args.question) ?? "").trim();
      // A leading "-" would reach the CLI as one of its flags, not as the target.
      const problem = !target ? `${what} is required` : target.startsWith("-") ? `${what} can't start with "-"` : "";
      if (problem) {
        reply(id, { content: [{ type: "text", text: `vena: ${problem}.` }], isError: true });
        continue;
      }
      const { text, failed } = await run(target, flagsOf(args));
      reply(id, { content: [{ type: "text", text }], isError: failed });
    } else if (method === "ping") {
      reply(id, {});
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }
}
