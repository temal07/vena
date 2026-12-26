/**
 * Helpers shared by the engine tests: each turns collectVariables' or
 * analyse's output into something short to assert on.
 */
import { parse } from '@typescript-eslint/typescript-estree';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { analyse } from '../../scripts/analyse';
import { collectVariables } from '../../scripts/engine';

// A function to flatten the messy output into the
// thing you want to assert on
export function edges(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            // one use can feed several declarations — flatten to one string each
            for (const fed of use.feeds ?? []) output.push(`${decl.name} -> ${fed.name}`)
        }
    }
    return output.sort();
}

// `edges` only sees uses that carry a feeds edge. Some gaps are about the use
// being dropped entirely, with no edge involved — count uses per name instead.
export function useCounts(source: string): Record<string, number> {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");

    const counts: Record<string, number> = {};
    for (const decl of results.declarations) {
        counts[decl.name] = (counts[decl.name] ?? 0) + decl.uses.length;
    }
    return counts;
}

// Gap 11 — a use of `console` was counted as a resolution failure, which put a
// permanent floor under the rate and hid real regressions behind it. Names no
// project declares now land in their own `external` bucket, so `unresolved` is
// the only number that moves when coverage actually changes.
export function lookups(source: string) {
    const ast = parse(source, { loc: true, range: true });
    return collectVariables(ast as any, "/test.ts").lookups;
}

// Gaps 13 and 14, end to end. These are the first tests that run `analyse`
// rather than `collectVariables`, because neither gap is reachable from a
// source string — one is about a file extension and the other about surviving
// a file. Fixtures are written to a temp dir rather than committed: a
// deliberately unparseable `.ts` in the repo would fail `tsc --noEmit`.
export async function fixtureDir(files: Record<string, string>): Promise<string> {
    const dir = `${tmpdir()}/vena-test-${crypto.randomUUID()}`;
    for (const [name, body] of Object.entries(files)) {
        await Bun.write(`${dir}/${name}`, body);
    }
    return dir;
}

// Gap 7 — the resolver appended `.ts` to every local import, so anything that
// wasn't literally `<base>.ts` silently failed to link. On Hono that was 365 of
// 1,505 specifiers (24.3%), every one of them a directory import, and the graph
// reported nothing: a missing cross-file edge looks exactly like two things that
// never touched. `resolveImport` is checked against a Set rather than the disk
// because the question is "did we analyse this file?", not "does this exist?" —
// a `.d.ts` exists but isProjectSource excluded it, so linking to it would point
// at a node the graph doesn't contain. That also makes these tests pure.
export const FILES = new Set([
    "/p/exact.js",
    "/p/plain.ts",
    "/p/util/index.ts",
    "/p/helper.ts",
    "/p/both.ts",
    "/p/both/index.ts",
]);

// Gap 16 — a call to an imported function used to drop every argument. The
// callee resolved to the local import binding, which has no `params`, so
// `currentFeedTargets` became `[]` and the interprocedural chain stopped dead
// at the file boundary. On Hono that was 272 call sites. The fix defers the
// feed: the placeholder carries a negative `start` (no real declaration has
// one — starts are byte offsets), and `analyse` rewrites it once the import
// has been linked to the file that actually declares the function.
//
// These have to go through `analyse`; `collectVariables` sees one file and
// cannot express the gap at all.
export async function crossFileEdges(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const names = graph.edges.map((e) => `${nameById.get(e.source)} -> ${nameById.get(e.target)}`);
    await rm(dir, { recursive: true, force: true });
    return names.sort();
}

// A deferred argument that never finds a parameter falls back to gap 18's
// pass-through, exactly as a call that was never deferred would. It used to
// vanish, so every call into a package (`path`, `fs`, any npm import) dropped
// its arguments while built-ins like `atob` kept theirs.
/** Like crossFileEdges, with `~` marking inferred edges. */
export async function crossFileEdgesMarked(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const names = graph.edges.map((e) => `${e.inferred ? "~" : ""}${nameById.get(e.source)} -> ${nameById.get(e.target)}`);
    await rm(dir, { recursive: true, force: true });
    return names.sort();
}

/** `name -> fed` for every feed, with `~` prefixed when the feed was inferred. */
export function feedsWithMarks(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                output.push(`${fed.inferred ? "~" : ""}${decl.name} -> ${fed.name}`);
            }
        }
    }
    return output.sort();
}

/** Like feedsWithMarks, but each end carries its declaration line, so two
 *  declarations with the same name can be told apart. */
export function feedsByLine(lines: string[]): string[] {
    const ast = parse(lines.join("\n"), { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                output.push(`${fed.inferred ? "~" : ""}${decl.name}@${decl.line} -> ${fed.name}@${fed.line}`);
            }
        }
    }
    return output.sort();
}

// Both gaps are cross-file and both fail as silence, so every test goes through
// `analyse` and most of them assert on `imports` as well as on edges: an
// unlinked import has to land in the right bucket, or the counter that is
// supposed to make missing edges visible goes blind again — which is exactly
// what gap 22 found it doing.
export async function linkFixture(files: Record<string, string>) {
    const dir = await fixtureDir(files);
    const { graph, imports, unlinkedImports } = await analyse(dir);
    const nameById = new Map(graph.nodes.map((n) => [n.id, n.name]));
    const edges = graph.edges.map((e) => `${nameById.get(e.source)} -> ${nameById.get(e.target)}`).sort();
    await rm(dir, { recursive: true, force: true });
    return { edges, imports, unlinkedImports };
}

export const greetModule = `export function greet(name) { return name }`;

export const greetCaller = (from: string, local = "greet") =>
    `import { ${local} } from "${from}"; const who = "ada"; const out = ${local}(who);`;

/** Every field node as `name@line`, sorted. */
export function fieldsOf(lines: string[]): string[] {
    const ast = parse(lines.join("\n"), { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    return results.declarations.filter((d) => d.kind === "field").map((d) => `${d.name}@${d.line}`).sort();
}

// An edge said a value reached a target, never what arrived: the value itself,
// a part of it, something computed from it. `title -> title` and
// `title.trim() -> title` looked the same. Each feed now says.
/** `name -[shape]-> target`, `->` alone for the value itself; `~` for inferred. */
export function feedsWithShapes(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                const arrow = fed.shape && fed.shape !== "same" ? `-[${fed.shape}]->` : "->";
                output.push(`${fed.inferred ? "~" : ""}${decl.name} ${arrow} ${fed.name}`);
            }
        }
    }
    return output.sort();
}

export async function crossFileEdgesWithShapes(files: Record<string, string>): Promise<string[]> {
    const dir = await fixtureDir(files);
    const { graph } = await analyse(dir);
    await rm(dir, { recursive: true, force: true });
    const byId = new Map(graph.nodes.map((n) => [n.id, n.name]));
    return graph.edges.map((e) => `${byId.get(e.source)} ${e.shape ? `-[${e.shape}]->` : "->"} ${byId.get(e.target)}`).sort();
}

// `{ body: data }` puts `data` under `.body`; `share.id` takes `.id` out. The
// property is recorded on the feed, so a trace can keep a value stored under
// one property from leaking out through a read of another (vena-trace).
/** `name -[shape .key]-> target`, `into`/`from` printed as the property. */
export function feedsWithKeys(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                const key = fed.into ?? fed.from;
                const label = fed.shape && fed.shape !== "same" ? `-[${fed.shape}${key ? ` .${key}` : ""}]->` : "->";
                output.push(`${fed.inferred ? "~" : ""}${decl.name} ${label} ${fed.name}`);
            }
        }
    }
    return output.sort();
}

// Hono's mount(): `const handler: MiddlewareHandler = async (c, next) => { … c.req.raw … }`.
// `c` has no annotation of its own; its type comes from `MiddlewareHandler`,
// declared as `(c: Context, next: Next) => …`. Without it `c.req.raw` resolved
// to nothing, and the trace never showed the request reaching mount().
export const CTX = `class Req { raw = 1 } class Other { raw = 2 } class Ctx { req = new Req() }`;

/** The conditions on each use that carries a value, as `name: cond, cond`. */
export function conditionsOf(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of results.declarations) {
        for (const use of decl.uses) {
            if (!use.when) continue;
            output.push(`${decl.name}@${use.line}: ${use.when.map((g) => `${g.not ? "not " : ""}${source.slice(g.range[0], g.range[1])}`).join(", ")}`);
        }
    }
    return output.sort();
}

/** How each use is used, as `name@line: .a .b() → role detail`, in source order. */
export function howOf(source: string): string[] {
    const ast = parse(source, { loc: true, range: true, jsx: true });
    const results = collectVariables(ast as any, "/test.tsx");
    // A slot (a call through a value, waiting for its functions) is no declaration of the source.
    const uses = results.declarations.filter((decl) => decl.kind !== "slot").flatMap((decl) => decl.uses.map((use) => ({ decl, use })));
    uses.sort((a, b) => a.use.start - b.use.start);
    return uses.map(({ decl, use }) => {
        const how = use.how;
        if (!how) return `${decl.name}@${use.line}: -`;
        const chain = how.chain ? `${how.chain.join(" ")} → ` : "";
        return `${decl.name}@${use.line}: ${chain}${how.role}${how.detail ? ` ${how.detail}` : ""}`;
    });
}

/** `name -[part path]-> target` for part feeds, with the full path when there is one. */
export function feedsWithPaths(source: string): string[] {
    const ast = parse(source, { loc: true, range: true });
    const results = collectVariables(ast as any, "/test.ts");
    const output: string[] = [];
    for (const decl of [...results.declarations, ...results.globals.values()]) {
        for (const use of decl.uses) {
            for (const fed of use.feeds ?? []) {
                if (fed.shape !== "part") continue;
                output.push(`${decl.name} -[part ${fed.fromPath ?? fed.from ?? ""}]-> ${fed.name}`);
            }
        }
    }
    return output.sort();
}
