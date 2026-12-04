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
import { graphSource } from "./graph";

const freshGraph = graphSource(process.cwd());

serveStdio(() => {
    const server = new McpServer(
        { name: "vena", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );

    server.registerTool(
        "vena_dependents",
        {
            title: "What depends on this data",
            description:
                "Follow a value forward through the code, across files, and list every place that still uses it: " +
                "variables, parameters, returns and call results it flows into. Call this BEFORE changing a variable, " +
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
            }),
        },
        async ({ target, strict, maxDepth, maxNodes }) => {
            const { graph, index } = await freshGraph();
            const answer = dependents(graph, index, target, { strict, maxDepth, maxNodes });
            return { content: [{ type: "text", text: answer.text }], isError: answer.isError };
        },
    );

    return server;
});
