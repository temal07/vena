/**
 * The live graph's one rule: after any series of edits it is the graph a
 * fresh build of the same folder gives, byte for byte. A file that doesn't
 * parse is the exception, on purpose: a build drops it, the live graph keeps
 * its last good version and says so.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, rename, rm, symlink } from "fs/promises";
import { join } from "path";
import { analyse } from "../../scripts/analyse";
import { LiveProject } from "../../scripts/live/project";
import { formatStarts, rankStarts } from "../../scripts/query/ask";
import { indexGraph } from "../../scripts/query/graph";
import { fixtureDir } from "../engine/helpers";

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

async function open(files: Record<string, string>) {
    const dir = await fixtureDir(files);
    dirs.push(dir);
    const live = new LiveProject(dir);
    await live.sync();
    return {
        dir, live,
        write: (name: string, text: string) => Bun.write(join(dir, name), text),
        remove: (name: string) => rm(join(dir, name)),
        graph: () => JSON.stringify(live.current().analysis.graph),
        fresh: async () => JSON.stringify((await analyse(dir)).graph),
        edges: () => {
            const { graph } = live.current().analysis;
            const name = new Map(graph.nodes.map((n) => [n.id, `${n.file.slice(dir.length + 1)}:${n.name}`]));
            return graph.edges.map((e) => `${name.get(e.source)} -> ${name.get(e.target)}`);
        },
    };
}

const caller = (from: string) => `import { greet } from "${from}";\nconst who = "ada";\nexport const out = greet(who);\n`;
const greet = `export function greet(name: string) { return name; }\n`;

describe("a live project", () => {
    test("reads only the file that changed", async () => {
        const p = await open({ "a.ts": greet, "b.ts": caller("./a"), "c.ts": "export const c = 1;\n" });
        expect(await p.live.sync()).toBe(0);
        const before = p.live.current();
        expect(p.live.current()).toBe(before);       // nothing changed: not linked again

        await p.write("a.ts", `// moved down\n${greet}`);
        expect(await p.live.sync()).toBe(1);
        expect(p.graph()).toBe(await p.fresh());
        expect(p.edges()).toContain("b.ts:who -> a.ts:name");
    });

    test("saving a file unchanged reads nothing again", async () => {
        const p = await open({ "a.ts": greet });
        const before = p.live.current();
        await Bun.sleep(5);
        await p.write("a.ts", greet);
        expect(await p.live.sync()).toBe(0);
        expect(p.live.current()).toBe(before);
    });

    test("an added file is what another file's alias now means, and a deleted one isn't", async () => {
        const p = await open({
            "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./gen/*", "./src/*"] } } }`,
            "src/a.ts": greet,
            "b.ts": caller("@/a"),
        });
        expect(p.edges()).toContain("b.ts:who -> src/a.ts:name");

        await p.write("gen/a.ts", greet);
        expect(await p.live.sync()).toBe(2);          // the new file, and b.ts, whose import moved
        expect(p.edges()).toContain("b.ts:who -> gen/a.ts:name");
        expect(p.graph()).toBe(await p.fresh());

        await p.remove("gen/a.ts");
        await p.live.sync();
        expect(p.edges()).toContain("b.ts:who -> src/a.ts:name");
        expect(p.graph()).toBe(await p.fresh());
    });

    test("tsconfig (and what it extends) and package.json change what specifiers mean", async () => {
        const p = await open({
            "tsconfig.json": `{ "extends": "./base.json" }`,
            "base.json": `{ "compilerOptions": { "paths": {} } }`,
            "packages/x/package.json": `{ "name": "@acme/x" }`,
            "packages/x/index.ts": greet,
            "b.ts": caller("~x"),
            "c.ts": caller("@acme/y"),
        });
        expect(p.edges().filter((e) => e.endsWith("index.ts:name"))).toEqual([]);

        await p.write("base.json", `{ "compilerOptions": { "paths": { "~x": ["./packages/x/index.ts"] } } }`);
        await p.live.sync();
        expect(p.edges()).toContain("b.ts:who -> packages/x/index.ts:name");
        expect(p.graph()).toBe(await p.fresh());

        await p.write("packages/x/package.json", `{ "name": "@acme/y" }`);
        await p.live.sync();
        expect(p.edges()).toContain("c.ts:who -> packages/x/index.ts:name");
        expect(p.graph()).toBe(await p.fresh());
    });

    test("a half-written file keeps its last good version, marked stale, until it parses", async () => {
        const p = await open({ "a.ts": greet, "b.ts": caller("./a") });
        const before = p.graph();
        await p.write("a.ts", "export function greet(name: str");
        await p.live.sync();
        expect(p.graph()).toBe(before);
        expect(p.live.freshness().stale.map((s) => s.file)).toEqual(["a.ts"]);
        expect(p.live.freshness().stale[0]!.reason).not.toBe("");

        await p.write("a.ts", greet.replace("name;", "name + name;"));
        await p.live.sync();
        expect(p.live.freshness().stale).toEqual([]);
        expect(p.graph()).toBe(await p.fresh());
    });

    test("a file that never parsed is reported missing", async () => {
        const p = await open({ "a.ts": greet, "bad.ts": "const = ;" });
        expect(p.live.freshness().missing.map((s) => s.file)).toEqual(["bad.ts"]);
        expect(p.graph()).toBe(await p.fresh());
        await p.write("bad.ts", "export const good = 1;\n");
        await p.live.sync();
        expect(p.live.freshness().missing).toEqual([]);
        expect(p.graph()).toBe(await p.fresh());
    });

    test("a stale file still follows its imports when other files change", async () => {
        const paths = (to: string) => `{ "compilerOptions": { "paths": { "@a": ["${to}"] } } }`;
        const p = await open({ "tsconfig.json": paths("./a.ts"), "a.ts": greet, "a2.ts": greet, "b.ts": caller("@a") });
        await p.write("b.ts", "import {");
        await p.write("tsconfig.json", paths("./a2.ts"));
        await p.live.sync();
        expect(p.edges()).toContain("b.ts:who -> a2.ts:name");
        expect(p.live.freshness().stale.map((s) => s.file)).toEqual(["b.ts"]);
    });

    test("quotes its own text, and leaves other graphs in the process to theirs", async () => {
        const quoted = (graph: Parameters<typeof rankStarts>[0]) => {
            const starts = rankStarts(graph, indexGraph(graph), "the `who` variable", {});
            return formatStarts(graph, "who", { starts, total: starts.length, clear: false }).join("\n");
        };
        const other = await open({ "o.ts": caller("./a").replace("ada", "from disk"), "a.ts": greet });
        const { graph: built } = await analyse(other.dir);
        const p = await open({ "a.ts": greet, "b.ts": caller("./a") });
        const live = p.live.current().analysis.graph;
        await p.write("b.ts", "const who = ");              // half-written: the last good text is quoted
        await p.live.sync();
        expect(p.live.current().analysis.graph).toBe(live);
        expect(quoted(live)).toContain('const who = "ada";');
        expect(quoted(built)).toContain('const who = "from disk";');
    });

    test("a link to nowhere doesn't stop the rest", async () => {
        const p = await open({ "a.ts": greet, "b.ts": caller("./a") });
        await symlink(join(p.dir, "nowhere.ts"), join(p.dir, "link.ts"));
        await p.live.sync();
        expect(p.edges()).toContain("b.ts:who -> a.ts:name");
        await p.write("b.ts", caller("./a").replaceAll("who", "you"));
        await p.live.sync();
        expect(p.edges()).toContain("b.ts:you -> a.ts:name");
    });
});

/** A small repeatable random source, so a failing run can be run again. */
function random(seed: number) {
    return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
    };
}

describe("after any series of edits, the live graph is a fresh build's", () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) test(`seed ${seed}`, async () => {
        const next = random(seed);
        const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
        const NAMES = ["a", "b", "c", "d"] as const;
        const DIRS = ["", "src/", "gen/", "packages/x/"] as const;
        const anyPath = () => `${pick(DIRS)}${pick(NAMES)}${pick([".ts", ".tsx", "/index.ts"])}`;
        const specifier = () => pick([
            `./${pick(NAMES)}`, `../${pick(NAMES)}`, `../src/${pick(NAMES)}`, `@/${pick(NAMES)}`, `@acme/x/${pick(NAMES)}`, "@acme/x", "zod"]);
        const source = () => [
            `import { f as g, Box, conf } from "${specifier()}";`,
            pick([`export * from "${specifier()}";`, `export { f as h } from "${specifier()}";`, ""]),
            `export class Box ${pick(["", "extends Base "])}{ held = ""; put(v: string) { this.held = v; return v; } }`.replace("class Box", pick(["class Box", "class Other"])),
            `export const conf = { mode: process.env.MODE };`.replace("conf", pick(["conf", "conf2"])),
            `export function f(${pick(["x: string", "{ x }: { x: string }", "x: string, y?: string"])}) { if (x) return x; return g(x); }`,
            `const box = new Box(); box.put(String(conf)); conf.mode = f("v");`,
            `export const out = [1].map((n) => f(String(n)));`,
        ].join("\n") + "\n";
        const tsconfig = () => `{ "compilerOptions": { "paths": { "@/*": ${pick([`["./src/*"]`, `["./gen/*", "./src/*"]`, `["./*"]`])} } } }`;
        const packageJson = () => pick([`{ "name": "@acme/x" }`, `{ "name": "@acme/x", "main": "./a.ts" }`, `{ "name": "other" }`, `{ nope`]);

        const p = await open({ "src/a.ts": source(), "b.ts": source(), "tsconfig.json": tsconfig() });
        const present = new Set(["src/a.ts", "b.ts"]);
        for (let step = 0; step < 40; step++) {
            // One to three edits between looks, as an agent makes them.
            for (let edits = 1 + Math.floor(next() * 3); edits > 0; edits--) {
                const what = next();
                if (what < 0.55 || present.size < 2) {
                    const path = what < 0.3 && present.size ? pick([...present]) : anyPath();
                    await p.write(path, source());
                    present.add(path);
                } else if (what < 0.7) {
                    const path = pick([...present]);
                    await p.remove(path);
                    present.delete(path);
                } else if (what < 0.8) {
                    const from = pick([...present]), to = anyPath();
                    await mkdir(join(p.dir, to, ".."), { recursive: true });
                    await rename(join(p.dir, from), join(p.dir, to));
                    present.delete(from);
                    present.add(to);
                } else if (what < 0.9) await p.write("tsconfig.json", tsconfig());
                else await p.write("packages/x/package.json", packageJson());
            }
            // Sometimes a file is caught half-written, then finished.
            if (next() < 0.25) {
                const path = pick([...present]);
                await p.write(path, source().slice(0, 40));
                await p.live.sync();
                p.graph();
                await p.write(path, source());
            }
            await p.live.sync();
            if (p.graph() !== await p.fresh()) throw new Error(`seed ${seed}: differs from a fresh build after step ${step}`);
        }
    });
});
