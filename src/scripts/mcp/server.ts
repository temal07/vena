#!/usr/bin/env bun
/**
 * vena-mcp: Vena's tools for coding agents, over MCP on stdio.
 *
 * Answers about the project in the directory it is started in. Nothing here may
 * print to stdout: stdio MCP uses stdout for its own messages, so debug output
 * goes to console.error.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { dependents } from "./dependents";
import { existing } from "./existing";
import { graphSource } from "./graph";

const freshGraph = graphSource(process.cwd());

/**
 * Shown to the agent at the start of every session, unlike tool
 * descriptions, which clients may load only on demand. Without it, agents
 * reached for grep and never called a Vena tool (Hono, 2026-12-07).
 */
const INSTRUCTIONS = `Vena answers questions about how data flows through this TypeScript/JavaScript project, from a dataflow graph of the code. Prefer it over grep and reading files for:

- Before writing code that checks, converts, parses or compares a value: call vena_existing with the data (file:line:name) and the code you plan to write. It finds code that already does the same steps to the same data, across files, including through variables, function calls and imports, which grep can't follow, and it treats a check and its opposite (=== / !==) as the same.
- Before changing a variable, parameter, field or return value: call vena_dependents to see everything that still uses it.

Name data with its file: file:line:name (src/user.ts:42:email), or global:process for environment variables.`;

serveStdio(() => {
    const server = new McpServer(
        { name: "vena", version: "0.1.0" },
        { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
    );

    server.registerTool(
        "vena_dependents",
        {
            title: "What depends on this data",
            description:
                "Follow a value forward through the code, across files, and list every place that still uses it: " +
                "variables, parameters, returns and call results it flows into, and under each step a `uses:` line " +
                "with every place that reads it there and how (checked, compared, .field read, passed to f, changed). " +
                "Call this BEFORE changing a variable, " +
                "parameter, field or function's return value, to find the code that would break. " +
                "Steps marked ~inferred passed through a call Vena could not resolve, so they are likely, not proven. " +
                "Name the exact data with its file: file:line:name (preferred, always one value, e.g. src/user.ts:42:email), " +
                "file:name or file:line. A bare name without a file is rejected. " +
                "If several declarations match, the tool lists exact addresses to call again with.",
            inputSchema: z.object({
                target: z.string().describe("The data to follow, as file:line:name, e.g. src/user.ts:42:email"),
                strict: z.boolean().optional().describe("Proven steps only; drop ~inferred ones. Default false."),
                maxDepth: z.number().int().positive().optional().describe("How many hops to follow. Default 8."),
                maxNodes: z.number().int().positive().optional().describe("Most steps to return. Default 200."),
                tests: z.boolean().optional().describe("Also list uses in test files, which are otherwise only counted. Default false."),
            }),
        },
        async ({ target, strict, maxDepth, maxNodes, tests }) => {
            const { graph, index } = await freshGraph();
            const answer = dependents(graph, index, target, { strict, maxDepth, maxNodes, tests });
            return { content: [{ type: "text", text: answer.text }], isError: answer.isError };
        },
    );

    server.registerTool(
        "vena_existing",
        {
            title: "Does anything already do this to this data",
            description:
                "Before writing code that checks, converts, parses or compares a value, ask whether the project " +
                "already does the same steps to the same data, so you reuse it instead of writing a duplicate. " +
                "Give the data and the code you plan to write. Answers with each place doing those steps to that " +
                "data (\"matches 3 of 4 steps\", the function it is in, one line of its code), and small helpers " +
                "doing them to other data. \"Nothing\" means nothing in the project does it. " +
                "Name the data with its file: file:line:name (e.g. src/user.ts:42:email), file:name, " +
                "or global:process for process.env and other globals. Bare names are rejected.",
            inputSchema: z.object({
                data: z.string().describe("The data your code works on, as file:line:name, e.g. src/user.ts:42:email, or global:process"),
                code: z.string().describe("The code you plan to write, reading the data by that name, e.g. email.trim().toLowerCase()"),
            }),
        },
        async ({ data, code }) => {
            // Awaited first: the snippet goes through the same engine as a
            // build, and nothing yields between here and the answer.
            const fresh = await freshGraph();
            const answer = existing(fresh.graph, fresh.index, fresh.data(), data, code);
            return { content: [{ type: "text", text: answer.text }], isError: answer.isError };
        },
    );

    return server;
});
