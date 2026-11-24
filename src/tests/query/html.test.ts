/**
 * The web page (`--open` / `--html`): one trace as a flow diagram. These check
 * what goes into the page, not how a browser draws it.
 */
import { expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { analyse } from '../../scripts/analyse';
import { type Graph, indexGraph, parseArgs, resolveTarget, traverse } from '../../scripts/query';
import { formatHtml } from '../../scripts/query/html';
import { buildView } from '../../scripts/query/view';
import { fixtureDir, RESOLVE } from './helpers';

/** The page for `address` in the RESOLVE fixture, and the data embedded in it. */
async function pageOf(address: string, files: Record<string, string> = { "m.ts": RESOLVE }, direction: "forward" | "backward" = "forward") {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    const [start] = resolveTarget(graph as Graph, address);
    const index = indexGraph(graph as Graph);
    const result = traverse(graph as Graph, index, start!, { direction });
    const html = formatHtml(graph as Graph, index, result, { direction, target: address });
    const view = buildView(graph as Graph, index, result, { direction });
    await rm(dir, { recursive: true, force: true });
    const json = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)![1]!;
    return { html, data: JSON.parse(json), view: view! };
}

test("html: the page carries the trace the terminal layout shows", async () => {
    const { data, view } = await pageOf("m.ts:6:candidate");
    expect(data.start.name).toBe("candidate");
    expect(data.definition).toBe("base + ext");
    expect(data.madeFrom.parts.map((p: { name: string }) => p.name).sort()).toEqual(["base", "ext"]);
    // Same hops as the view the terminal draws, in the same order.
    const names = (hops: { name: string; children: unknown[] }[]): string[] =>
        hops.flatMap((h) => [h.name, ...names(h.children as never)]);
    expect(names(data.hops)).toEqual(names(view.hops));
    expect(data.hops[0].lead).toBe("returned by");
    expect(data.hops[0].conditions).toEqual(["only if not files.has(base) and files.has(candidate)"]);
});

test("html: a value leaving through return points at the return line", async () => {
    const { data } = await pageOf("m.ts:6:candidate");
    // resolve() starts on line 3; the return of candidate is on line 7.
    expect(data.hops[0].line).toBe(7);
    const excerpt = data.code[`${data.hops[0].node.path}:7`];
    expect(excerpt.lines[7 - excerpt.from]).toContain("return candidate");
});

test("html: source text can't close the script it's embedded in", async () => {
    const { html, data } = await pageOf("m.ts:2:label", { "m.ts": `const tag = "</script><b>x</b>";\nconst label = tag + "!";\nexport const out = label;\n` });
    // One opening and one closing tag for each of the two scripts, nothing more.
    expect(html.match(/<\/script>/g)!.length).toBe(2);
    expect(JSON.stringify(data.code)).toContain("</script><b>x</b>");
});

test("html: the page needs nothing from the network", async () => {
    const { html } = await pageOf("m.ts:6:candidate");
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
});

test("html: backward traces say where the value came from", async () => {
    const { data } = await pageOf("m.ts:11:found", { "m.ts": RESOLVE }, "backward");
    expect(data.direction).toBe("backward");
    expect(data.heading).toBe("Where it comes from");
    expect(data.madeFrom).toBeUndefined();
});

test("parseArgs: --open and --html", () => {
    expect(parseArgs(["x"]).open).toBe(false);
    expect(parseArgs(["x", "--open"]).open).toBe(true);
    expect(parseArgs(["x", "--html", "out.html"]).html).toBe("out.html");
    expect(() => parseArgs(["x", "--html"])).toThrow("--html needs a file path");
    expect(() => parseArgs(["x", "--html", "--back"])).toThrow("--html needs a file path");
    expect(() => parseArgs(["x", "--open", "--html", "o.html"])).toThrow("not both");
});
