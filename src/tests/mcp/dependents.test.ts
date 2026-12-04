/**
 * Tool 1 of the MCP server: the forward trace, and how it answers addresses
 * that match several declarations, none, or a line with no declaration.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rm, utimes } from 'fs/promises';
import { dependents } from '../../scripts/mcp/dependents';
import { graphSource } from '../../scripts/mcp/graph';
import { fixtureDir } from '../query/helpers';

const FILES = {
    "util.js": "export function clean(email) {\n  const trimmed = email.trim();\n  return trimmed.toLowerCase();\n}\nexport const email = \"admin@example.com\";\n",
    "main.js": "import { clean } from \"./util.js\";\nconst raw = process.argv[2];\nconst email = clean(raw);\nconsole.log(email);\n",
};

let dir: string;
let fresh: ReturnType<typeof graphSource>;

beforeAll(async () => {
    dir = await fixtureDir(FILES);
    fresh = graphSource(dir);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const ask = async (target: string, options = {}) => {
    const { graph, index } = await fresh();
    return dependents(graph, index, target, options);
};

test("dependents: follows a value forward across files", async () => {
    const { text, isError } = await ask("main.js:raw");
    expect(isError).toBeUndefined();
    expect(text).toContain("email [param] (util.js:1)");
    expect(text).toContain("trimmed [variable] (util.js:2)");
    expect(text).toContain("email [variable] (main.js:3)");
});

test("dependents: a bare name is rejected and asks for the file", async () => {
    const { text, isError } = await ask("email");
    expect(isError).toBe(true);
    expect(text).toContain("names no file");
    expect(text).toContain("file:line:name");
});

test("dependents: several matches are listed, not traced", async () => {
    const { text } = await ask("util.js:email");
    expect(text).toStartWith("2 declarations match util.js:email");
    expect(text).toContain("util.js:1:email [param]");
    expect(text).toContain("util.js:5:email [variable]");
    expect(text).not.toContain("->");
});

test("dependents: no match is an error the agent can read", async () => {
    const { text, isError } = await ask("nope.js:zzz");
    expect(isError).toBe(true);
    expect(text).toContain("Nothing matches nope.js:zzz");
});

test("graphSource: reuses the graph until a file changes, then rebuilds", async () => {
    const first = await fresh();
    expect(await fresh()).toBe(first);

    const main = `${dir}/main.js`;
    await Bun.write(main, FILES["main.js"].replace("console.log(email);", "const shout = email + \"!\";\n"));
    // Force a newer mtime even on filesystems with coarse timestamps.
    const later = new Date(Date.now() + 5000);
    await utimes(main, later, later);

    const second = await fresh();
    expect(second).not.toBe(first);
    expect((await ask("main.js:raw")).text).toContain("shout [variable] (main.js:4)");
});
