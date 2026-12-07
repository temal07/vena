/**
 * Data globals: `process`, `window`, `localStorage` and the rest of
 * DATA_GLOBALS get one node for the whole project.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { fixtureDir } from './helpers';

// Names no project declares were counted and dropped, so `process.env.X` was
// invisible: on ProjexMVP a reviewer caught `process.env.ADMIN_EMAILS` split
// by hand next to `isAdminEmail()`, which reads the same variable, and Vena
// had no way to see either read.

test("reads of a data global in two files land on one project-wide node", async () => {
    const dir = await fixtureDir({
        "auth.ts": `export const admins = () => process.env.ADMIN_EMAILS?.split(",");`,
        "route.ts": `const list = process.env.ADMIN_EMAILS; console.log(list);`,
    });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const globals = graph.nodes.filter((n) => n.kind === "global");
    expect(globals.map((n) => n.name)).toEqual(["process"]);
    expect(globals[0]!.uses.map((u) => u.how?.chain?.slice(0, 2).join(""))).toEqual([".env.ADMIN_EMAILS", ".env.ADMIN_EMAILS"]);
    // `console` is a tool, not data: still dropped.
    expect(graph.nodes.some((n) => n.name === "console")).toBe(false);
});

test("a global flows like any other value, and a local declaration still shadows it", async () => {
    const dir = await fixtureDir({
        "a.ts": `const port = process.env.PORT; function f(window) { return window.x; }`,
    });
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const name = new Map(graph.nodes.map((n) => [n.id, `${n.name}[${n.kind}]`]));
    expect(graph.edges.map((e) => `${name.get(e.source)} -> ${name.get(e.target)}`)).toEqual(["process[global] -> port[variable]"]);
    expect(graph.nodes.filter((n) => n.kind === "global").map((n) => n.name)).toEqual(["process"]);
});
