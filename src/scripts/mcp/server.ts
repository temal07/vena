#!/usr/bin/env bun
/**
 * vena-mcp: Vena as two MCP tools, vena_find (a question in plain words) and
 * vena_trace (an address). Each runs the vena-trace CLI next to this file and
 * returns its plain output, with mentions of the shell command renamed to the
 * tools. Speaks MCP's JSON-RPC over stdin/stdout, one message per line, and
 * needs no MCP library.
 *
 *   vena-mcp [graph.json]      (default: ./graph.json, written by `vena`)
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const USAGE = "usage: vena-mcp [graph.json]  (default: ./graph.json; build one with `vena` first)";

if (process.argv.includes("--help") || process.argv.includes("-h")) { console.log(USAGE); process.exit(0); }
const GRAPH = resolve(process.argv[2] ?? "graph.json");
if (!existsSync(GRAPH)) { console.error(`vena-mcp: no graph at ${GRAPH}\n${USAGE}`); process.exit(1); }
const CLI = resolve(import.meta.dir, "../query/cli.ts");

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
        back: { type: "boolean", description: "true: where the value comes from. Default: where it goes." },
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
        back: { type: "boolean", description: "true: where the value comes from. Default: where it goes." },
      },
      required: ["address"],
    },
  },
];

/** Runs the CLI and words its output for the tools instead of the shell command. */
function run(target: string, back: boolean): { text: string; failed: boolean } {
  const out = Bun.spawnSync([process.execPath, CLI, target, GRAPH, "--plain", ...(back ? ["--back"] : [])], { env: { ...process.env, NO_COLOR: "1" } });
  const raw = `${out.stdout.toString()}${out.stderr.toString()}`;
  const graph = GRAPH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const text = raw
    .replace(new RegExp(`→ vena-trace (\\S+) ${graph}((?: --\\w+)*)`, "g"), (_, address: string, flags: string) =>
      `→ vena_trace address: ${address}${flags.includes("--back") ? ", back: true" : ""}`)
    .replace(/Run the command under the one you mean/g, "Call vena_trace with the address under the one you mean")
    .replace(/To trace another, run the command under it\./g, "To trace another, call vena_trace with its address.")
    .replace(new RegExp(`For the whole trace: vena-trace (\\S+) ${graph}((?: --\\w+)*)`, "g"), (_, address: string) => `For the whole trace: vena_trace address: ${address}`)
    .replace(/run vena-trace on its address/g, "call vena_trace on its address")
    .replace(/^vena-trace: /gm, "vena: ");
  return { text, failed: out.exitCode !== 0 };
}

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id: unknown, result: object) => send({ jsonrpc: "2.0", id, result });

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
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
      const target = params?.name === "vena_find" ? String(args.question ?? "") : params?.name === "vena_trace" ? String(args.address ?? "") : "";
      if (!target) {
        reply(id, { content: [{ type: "text", text: `vena: ${params?.name === "vena_trace" ? "an address" : "a question"} is required.` }], isError: true });
        continue;
      }
      const { text, failed } = run(target, args.back === true);
      reply(id, { content: [{ type: "text", text }], isError: failed });
    } else if (method === "ping") {
      reply(id, {});
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }
}
