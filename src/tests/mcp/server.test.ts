/**
 * vena-mcp end to end: build a graph of a tiny fixture, start the server on
 * it, send JSON-RPC lines on stdin and check the answers on stdout.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { join } from 'path';
import { analyse } from '../../scripts/analyse';
import { fixtureDir } from '../query/helpers';

const SERVER = join(import.meta.dir, "../../scripts/mcp/server.ts");

let dir = "";
let graphPath = "";

beforeAll(async () => {
    dir = await fixtureDir({
        "util.ts": "export function clean(raw: string) {\n  return raw.trim()\n}\n",
        "main.ts": "import { clean } from \"./util\"\nconst email = clean(process.argv[2])\nconsole.log(email)\n",
    });
    const { graph } = await analyse(dir);
    graphPath = join(dir, "graph.json");
    await Bun.write(graphPath, JSON.stringify(graph));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** Starts the server, sends each message as one line, closes stdin and returns the replies by id. */
async function session(messages: object[], args: string[] = [graphPath]) {
    const proc = Bun.spawn(["bun", SERVER, ...args], { cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    for (const message of messages) proc.stdin.write(`${JSON.stringify(message)}\n`);
    await proc.stdin.end();
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const replies = new Map<unknown, any>();
    for (const line of out.split("\n").filter(Boolean)) {
        const reply = JSON.parse(line);
        replies.set(reply.id, reply);
    }
    return { replies, err, code, lines: out.split("\n").filter(Boolean).length };
}

const call = (id: number, name: string, args: object) =>
    ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("vena-mcp answers initialize, tools/list and a call of each tool", async () => {
    const { replies, code, lines } = await session([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        call(3, "vena_trace", { address: "main.ts:2:email" }),
        call(4, "vena_find", { question: "the 'raw' parameter of 'clean'" }),
        call(5, "vena_trace", { address: "util.ts:raw", back: true }),
    ]);

    expect(code).toBe(0);
    // The notification gets no reply: one line per request.
    expect(lines).toBe(5);

    const init = replies.get(1).result;
    expect(init.protocolVersion).toBe("2025-06-18");
    expect(init.capabilities).toEqual({ tools: {} });
    expect(init.serverInfo.name).toBe("vena");

    const tools = replies.get(2).result.tools;
    expect(tools.map((tool: any) => tool.name)).toEqual(["vena_find", "vena_trace"]);
    expect(tools[0].inputSchema.required).toEqual(["question"]);
    expect(tools[1].inputSchema.required).toEqual(["address"]);

    // Forward from `email`: it reaches the console.log on line 3.
    const trace = replies.get(3).result;
    expect(trace.isError).toBe(false);
    expect(trace.content[0].type).toBe("text");
    expect(trace.content[0].text).toContain("email [variable] (main.ts:2)");
    expect(trace.content[0].text).toContain("console.log");

    // The question finds the parameter, and the output names the tool, not the shell command.
    const found = replies.get(4).result;
    expect(found.isError).toBe(false);
    expect(found.content[0].text).toContain("→ vena_trace address: util.ts:1:raw");
    expect(found.content[0].text).toContain("console.log() [call] (main.ts:3)");
    expect(found.content[0].text).not.toContain("vena-trace ");

    // Backward from `raw`: it comes from process.argv.
    const back = replies.get(5).result;
    expect(back.isError).toBe(false);
    expect(back.content[0].text).toContain("process.argv");
});

test("vena-mcp reports a missing argument, an unknown tool and an unknown method", async () => {
    const { replies } = await session([
        call(1, "vena_trace", {}),
        { jsonrpc: "2.0", id: 2, method: "resources/list" },
        { jsonrpc: "2.0", id: 3, method: "ping" },
        call(4, "nope", { question: "x" }),
        // Would reach the CLI as its own flag.
        call(5, "vena_trace", { address: "--values" }),
    ]);
    expect(replies.get(1).result.isError).toBe(true);
    expect(replies.get(1).result.content[0].text).toBe("vena: an address is required.");
    expect(replies.get(2).error.code).toBe(-32601);
    expect(replies.get(3).result).toEqual({});
    expect(replies.get(4).error).toEqual({ code: -32602, message: "Unknown tool: nope" });
    expect(replies.get(5).result.isError).toBe(true);
    expect(replies.get(5).result.content[0].text).toBe(`vena: an address can't start with "-".`);
});

test("vena-mcp passes depth on, and its hints name the tool's arguments", async () => {
    const { replies } = await session([
        call(1, "vena_trace", { address: "util.ts:raw", depth: 1 }),
        call(2, "vena_trace", { address: "util.ts:raw", depth: 30 }),
    ]);
    const short = replies.get(1).result.content[0].text;
    expect(short).toContain("stopped at the depth limit — raise it with depth: N");
    expect(short).not.toContain("--depth");
    expect(short).not.toContain("console.log");
    expect(replies.get(2).result.content[0].text).toContain("console.log() [call] (main.ts:3)");
});

test("vena-mcp rewrites the commands when the graph's path has a space", async () => {
    const spaced = join(dir, "with space", "graph.json");
    await Bun.write(spaced, await Bun.file(graphPath).text());
    const { replies } = await session([call(1, "vena_find", { question: "the 'raw' parameter of 'clean'", back: true })], [spaced]);
    const text = replies.get(1).result.content[0].text;
    expect(text).toContain("→ vena_trace address: util.ts:1:raw, back: true");
    expect(text).not.toContain("vena-trace ");
});

test("vena-mcp reads ./graph.json by default and explains when there is none", async () => {
    const found = await session([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], []);
    expect(found.code).toBe(0);
    expect(found.replies.get(1).result.tools).toHaveLength(2);

    const missing = await session([], [join(dir, "nope.json")]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no graph at");
    expect(missing.err).toContain("usage: vena-mcp");
});
