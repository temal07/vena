/**
 * Tool 2's MCP handler: addresses as in tool 1, then the formatted answer.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { buildDataIndex, type DataIndex } from '../../scripts/existing/origins';
import { existing } from '../../scripts/mcp/existing';
import { indexGraph, type Graph, type GraphIndex } from '../../scripts/query';
import { fixtureDir } from '../engine/helpers';

let dir: string;
let graph: Graph;
let index: GraphIndex;
let data: DataIndex;

beforeAll(async () => {
    dir = await fixtureDir({
        "auth.ts": `export function isAdmin(email) {\n  const list = process.env.ADMINS?.split(",") ?? [];\n  return list.includes(email);\n}\nexport function other(email) { return email; }`,
    });
    graph = (await analyse(dir)).graph as Graph;
    index = indexGraph(graph);
    data = buildDataIndex(graph, index);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const ask = (target: string, code: string) => existing(graph, index, data, target, code);

test("answers with the existing code doing the same steps", () => {
    const answer = ask("global:process", `const admins = process.env.ADMINS?.split(",") ?? [];`);
    expect(answer.isError).toBeUndefined();
    expect(answer.text).toStartWith("Already done to this data (1):\n  auth.ts:2  in isAdmin(email)  matches 2 of 2 steps");
});

test("a bare name is refused, and the message names the global form", () => {
    const answer = ask("email", "email.trim()");
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain("global:process");
});

test("an ambiguous address lists the candidates instead of guessing", () => {
    expect(ask("auth.ts:email", "email.trim()").text).toStartWith("2 declarations match auth.ts:email. Call again with one of these addresses:");
});

test("a slightly wrong line uses the nearest declaration of that name, and says so", () => {
    expect(ask("auth.ts:3:email", "email.trim()").text).toStartWith("No auth.ts:3:email; used auth.ts:1:email");
});

test("code that doesn't parse is an error", () => {
    expect(ask("auth.ts:1:email", "email.trim(").isError).toBe(true);
});
