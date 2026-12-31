/**
 * Workspace packages: a monorepo's packages import each other by the name in
 * their package.json. Those specifiers used to read as npm dependencies, so
 * every edge between the repo's own packages was missing — 42% of Documenso's
 * imports and 43% of Cal's.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse, workspaceCandidates } from '../../scripts/analyse';
import { crossFileEdges, fixtureDir } from './helpers';

const pkg = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({ name, ...extra });
const GREET = `export function greet(name) { return name }`;

test("a subpath of a workspace package is a file in that package's directory", async () => {
    expect(await crossFileEdges({
        "packages/email/package.json": pkg("@acme/email"),
        "packages/email/templates/util.ts": GREET,
        "apps/web/main.ts": `import { greet } from "@acme/email/templates/util"; const msg = greet("hi");`,
    })).toContain("greet -> msg");
});

test("the bare package name is its main entry", async () => {
    expect(await crossFileEdges({
        "packages/lib/package.json": pkg("@acme/lib", { main: "./src/entry.ts" }),
        "packages/lib/src/entry.ts": GREET,
        "app.ts": `import { greet } from "@acme/lib"; const msg = greet("hi");`,
    })).toContain("greet -> msg");
});

test("the bare package name with no entry fields is its index file", async () => {
    expect(await crossFileEdges({
        "packages/lib/package.json": pkg("lib"),
        "packages/lib/index.ts": GREET,
        "app.ts": `import { greet } from "lib"; const msg = greet("hi");`,
    })).toContain("greet -> msg");
});

test("exports: a wildcard subpath maps onto its target pattern", async () => {
    expect(await crossFileEdges({
        "packages/ui/package.json": pkg("@acme/ui", { exports: { "./*": "./src/*.ts" } }),
        "packages/ui/src/button.ts": GREET,
        "app.ts": `import { greet } from "@acme/ui/button"; const msg = greet("hi");`,
    })).toContain("greet -> msg");
});

// Conditions are written for whoever imports the package; a static reader
// follows the one that names a source file, wherever it sits in the list.
test("exports: the condition that names a source file is the one followed", async () => {
    expect(await crossFileEdges({
        "packages/ui/package.json": pkg("@acme/ui", {
            exports: { ".": { import: "./dist/index.mjs", types: "./src/index.ts" } },
        }),
        "packages/ui/src/index.ts": GREET,
        "app.ts": `import { greet } from "@acme/ui"; const msg = greet("hi");`,
    })).toContain("greet -> msg");
});

test("the longest declared name wins, so a hyphenated sibling is not a subpath", () => {
    const workspaces = new Map([
        ["@acme/ui", [{ dir: "/r/ui" }]],
        ["@acme/ui-kit", [{ dir: "/r/ui-kit" }]],
        ["@acme/ui/nested", [{ dir: "/r/nested" }]],
    ]);
    expect(workspaceCandidates("@acme/ui-kit", workspaces)[0]).toBe("/r/ui-kit");
    expect(workspaceCandidates("@acme/ui/x", workspaces)).toEqual(["/r/ui/x"]);
    expect(workspaceCandidates("@acme/ui/nested/y", workspaces)).toEqual(["/r/nested/y"]);
    expect(workspaceCandidates("@acme/uix", workspaces)).toEqual([]);
    expect(workspaceCandidates("react", workspaces)).toEqual([]);
});

// A workspace package whose entry is only build output has no source here, so
// it stays a dependency — not an in-project import that failed.
test("a workspace package with no source behind its entry stays a package", async () => {
    const dir = await fixtureDir({
        "packages/built/package.json": pkg("built", { main: "./dist/index.js" }),
        "app.ts": `import { greet } from "built"; const msg = greet("hi");`,
    });
    const { unlinkedImports } = await analyse(dir);
    expect(unlinkedImports).toBe(0);
    await rm(dir, { recursive: true, force: true });
});

// jsx.ts decides "from a package" by whether the import's source is still a
// bare specifier. Resolved to a path, a workspace component is our code, so a
// prop reaches its parameter instead of passing around it.
test("jsx: a component from a workspace package gets its props", async () => {
    expect(await crossFileEdges({
        "packages/email/package.json": pkg("@acme/email"),
        "packages/email/invite.tsx": `export function Invite({ showSender }) { const line = showSender; return <p>{line}</p>; }`,
        "apps/web/send.tsx": `import { Invite } from "@acme/email/invite"; const flag = true; const el = <Invite showSender={flag} />;`,
    })).toContain("flag -> showSender");
});

// The resolver is handed to every module specifier, not only to imports: a
// barrel's `export * from` and `export { x } from` go through it too, and a
// monorepo's package index is mostly those.
test("a barrel re-exporting from a workspace package is followed to the declaration", async () => {
    const edges = await crossFileEdges({
        "packages/lib/package.json": pkg("@acme/lib"),
        "packages/lib/greet.ts": GREET,
        "packages/lib/shout.ts": `export function shout(name) { return name }`,
        "packages/ui/index.ts": `export * from "@acme/lib/greet"; export { shout } from "@acme/lib/shout";`,
        "app.ts": `import { greet, shout } from "./packages/ui"; const a = greet("hi"); const b = shout("hey");`,
    });
    expect(edges).toContain("greet -> a");
    expect(edges).toContain("shout -> b");
});

// tsconfig `paths` is the project saying outright what a specifier means, so
// when it maps a name a workspace package also declares, the mapping wins.
test("a tsconfig paths mapping wins over a workspace package of the same name", async () => {
    const edges = await crossFileEdges({
        "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@acme/lib": ["./shim/lib.ts"] } } }),
        "packages/lib/package.json": pkg("@acme/lib"),
        "packages/lib/index.ts": `export function greet(pkgName) { return pkgName }`,
        "shim/lib.ts": `export function greet(shimName) { return shimName }`,
        "app.ts": `import { greet } from "@acme/lib"; const who = "hi"; const msg = greet(who);`,
    });
    expect(edges).toContain("who -> shimName");
    expect(edges).not.toContain("who -> pkgName");
});

// A name declared twice (a copied example deeper in the tree) keeps the
// shallower one first, and a package.json that isn't JSON is skipped, not fatal.
test("a duplicated name prefers the shallower package; a malformed package.json is skipped", async () => {
    const edges = await crossFileEdges({
        "packages/lib/package.json": pkg("@acme/lib"),
        "packages/lib/index.ts": `export function greet(realName) { return realName }`,
        "examples/demo/packages/lib/package.json": pkg("@acme/lib"),
        "examples/demo/packages/lib/index.ts": `export function greet(copyName) { return copyName }`,
        "broken/package.json": `{ "name": "@acme/broken", `,
        "app.ts": `import { greet } from "@acme/lib"; const who = "hi"; const msg = greet(who);`,
    });
    expect(edges).toContain("who -> realName");
    expect(edges).not.toContain("who -> copyName");
});
