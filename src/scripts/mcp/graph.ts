/**
 * The graph the MCP tools answer from, kept fresh while an agent edits files.
 *
 * Built in memory on the first call and rebuilt only when a source file was
 * added, removed or saved since the last build. Nothing is written to the
 * user's project.
 */
import { Glob } from "bun";
import { stat } from "fs/promises";
import { resolve } from "path";
import { analyse, isProjectSource } from "../analyse";
import { buildDataIndex, type DataIndex } from "../existing/origins";
import { indexGraph, type Graph, type GraphIndex } from "../query/graph";

export type FreshGraph = {
    graph: Graph;
    index: GraphIndex;
    /** Tool 2's index of every read by where its data comes from. Built on
     *  first use, then kept until the graph is rebuilt. */
    data(): DataIndex;
};

/** The same files `analyse` reads, so a change it would see is a change here. */
const SOURCES = new Glob("**/*.{ts,tsx,js,jsx,mjs,cjs}");

/**
 * Every source file with its last-modified time, as one string. Two equal
 * signatures mean no file was added, removed or saved in between.
 */
async function signature(projectDir: string): Promise<string> {
    const entries: string[] = [];
    for await (const file of SOURCES.scan(projectDir)) {
        if (!isProjectSource(file)) continue;
        const { mtimeMs } = await stat(resolve(projectDir, file));
        entries.push(`${file}:${mtimeMs}`);
    }
    return entries.sort().join("\n");
}

export function graphSource(projectDir: string): () => Promise<FreshGraph> {
    let built: { signature: string; fresh: FreshGraph } | undefined;
    /** A build in progress, shared so two calls at once don't build twice. */
    let building: Promise<FreshGraph> | undefined;

    async function build(): Promise<FreshGraph> {
        const current = await signature(projectDir);
        if (built && built.signature === current) return built.fresh;
        // analyse's graph type is the engine's; the query side reads the same
        // JSON shape under its own type, as vena-trace does after a JSON round trip.
        const graph = (await analyse(projectDir)).graph as Graph;
        const index = indexGraph(graph);
        let data: DataIndex | undefined;
        const fresh: FreshGraph = { graph, index, data: () => (data ??= buildDataIndex(graph, index)) };
        built = { signature: current, fresh };
        return fresh;
    }

    return () => {
        building ??= build().finally(() => { building = undefined; });
        return building;
    };
}
