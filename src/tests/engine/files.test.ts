/**
 * Which files are analysed and how: project source, JSX, and surviving a
 * file that doesn't parse.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { allowsJsx, analyse, isProjectSource } from '../../scripts/analyse';
import { fixtureDir } from './helpers';

// Gap 10 — IGNORED_DIRS covers the usual homes for vendored code, but a
// checked-in bundle can live anywhere: src/viewer/lib/cytoscape.min.js was
// 8,621 of this repo's 8,876 nodes and swamped every whole-project number.
test("a minified bundle is not project source", () => {
    expect(isProjectSource("src/viewer/lib/cytoscape.min.js")).toBe(false);
    expect(isProjectSource("dist/app.min.mjs")).toBe(false);
});

test("ordinary source under lib/ is still project source", () => {
    expect(isProjectSource("src/viewer/lib/helpers.js")).toBe(true);
    expect(isProjectSource("src/scripts/engine.ts")).toBe(true);
});

test("vendored directories and ambient declarations stay excluded", () => {
    expect(isProjectSource("node_modules/foo/index.js")).toBe(false);
    expect(isProjectSource("src/types/global.d.ts")).toBe(false);
});

// Gap 13 — the glob has always matched `.tsx`/`.jsx`, but `parse` was never
// told, so `<div>` was read as a less-than. `.ts` has to stay false: there
// `<T>expr` is a type assertion, which is the whole reason TypeScript splits
// the two extensions.
test("JSX is enabled for every extension except .ts", () => {
    expect(allowsJsx("a.tsx")).toBe(true);
    expect(allowsJsx("a.jsx")).toBe(true);
    expect(allowsJsx("a.js")).toBe(true);
    expect(allowsJsx("a.ts")).toBe(false);
});

test("one unparseable file does not take the whole run with it", async () => {
    const dir = await fixtureDir({
        "good.ts": `function foo(){ return 1 } const x = foo();`,
        "broken.ts": `function ( { { const =`,
    });
    const { filesAnalysed, skipped, graph } = await analyse(dir);

    expect(filesAnalysed).toBe(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.file).toEndWith("broken.ts");
    expect(skipped[0]!.reason.length).toBeGreaterThan(0);
    // the good file still produced a graph — a degraded result, not no result
    expect(graph.nodes.map((n) => n.name)).toContain("foo");

    await rm(dir, { recursive: true, force: true });
});

test("a .tsx file is analysed rather than failing to parse", async () => {
    const dir = await fixtureDir({
        "view.tsx": `const cls = "box"; const el = <div className={cls}>hi</div>;`,
    });
    const { filesAnalysed, skipped, graph } = await analyse(dir);

    expect(skipped).toHaveLength(0);
    expect(filesAnalysed).toBe(1);
    expect(graph.nodes.map((n) => n.name)).toContain("cls");

    await rm(dir, { recursive: true, force: true });
});
