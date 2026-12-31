/**
 * A project whose graph stays current while its files are edited. It keeps
 * every file's own records in memory, reads again only the files that
 * changed, and links them all again (see linkProject).
 *
 * What changed is found by looking at the disk, before every answer: list the
 * files and compare each one's size and times with the last look. That takes
 * tens of milliseconds on a repo of 5,000 files, and it means an edit saved
 * before a question is always in the answer. A file watcher can't promise
 * that, because its events arrive some time after the save; here it is only a
 * hint to get ready early (see server.ts).
 *
 * The rule everything here answers to: when every file parses, the live graph
 * is the graph a fresh build of the same folder gives, byte for byte.
 */
import { statSync } from "fs";
import { relative } from "path";
import {
  linkProject, listProject, parseSource, skippedFile, specifierResolver,
  type Analysis, type ProjectRecords,
} from "../analyse";
import { readPathsConfig } from "../analyse/config";
import { readWorkspacePackages } from "../analyse/workspaces";
import { collectVariables, relativeSpecifierResolver, type SpecifierResolver } from "../engine";
import { readSourcesFrom } from "../query/ask";
import { indexGraph, type GraphIndex } from "../query/graph";
import type { Results } from "../types";

/** One version of a file that parsed, and what reading it gave. */
type Version = {
  text: string;
  results: Results;
  /** Every specifier the file names, and what it meant when the file was
   *  read. That depends on other files, so it is asked again when they change. */
  resolved: Map<string, string>;
};

type LiveFile = {
  /** Size and times at the last look. */
  stamp: string;
  /** The text at the last look, whether it parses or not; undefined when it couldn't be read. */
  text: string | undefined;
  /** The last version that parsed; absent when none has yet. */
  good?: Version;
  /** Why `text` can't be used, when it can't. */
  problem?: string;
};

/** How far a graph is behind the disk, for the reader of an answer. */
export type Freshness = {
  /** Every edit saved before this moment (ms) is in the graph. */
  asOf: number;
  /** Files that don't parse right now; the graph has their last good version. */
  stale: { file: string; reason: string }[];
  /** Files that never parsed; the graph doesn't have them at all. */
  missing: { file: string; reason: string }[];
};

/** A listed file that can't be read has usually just been deleted, so the
 *  project is looked at again, this many times. One that still can't be read
 *  then (a broken link, no permission) is reported like one that won't parse. */
const MAX_LOOKS = 5;
const UNREADABLE = "can't be read";

/** A save often empties the file first and fills it a moment later. */
const EMPTY_SAVE_MS = 50;

/** Changes whenever the file is written or replaced; undefined when it is gone. */
function stampOf(path: string): string | undefined {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return undefined;
  }
}

/** The file's text, or undefined when it is gone. */
async function textOf(path: string): Promise<string | undefined> {
  try { return await Bun.file(path).text(); } catch { return undefined; }
}

export class LiveProject {
  /** In the order the project lists them, which is the order a build reads them in. */
  private files = new Map<string, LiveFile>();
  private resolve: SpecifierResolver = relativeSpecifierResolver;
  /** The files, tsconfig paths and package.json files `resolve` was made from. */
  private resolvedFrom = "";
  private asOf = 0;
  private linked?: { analysis: Analysis; index: GraphIndex };

  constructor(readonly dir: string) {}

  /** Brings the records up to date with the disk. Returns how many files were read again. */
  async sync(): Promise<number> {
    let read = 0;
    const count = () => { read++; };
    for (let look = 1; look < MAX_LOOKS; look++) if (await this.look(count, false)) return read;
    await this.look(count, true);
    return read;
  }

  /** The graph as of the last sync, linked again if anything changed since. */
  current(): { analysis: Analysis; index: GraphIndex } {
    if (!this.linked) {
      // The graph this replaces is garbage now. Left to itself Bun lets several
      // pile up before collecting them, each as big as the project: on Cal,
      // seven edits in a row left 3.3 GB without this and 2.1 GB with it, for
      // about 0.2 s a link.
      Bun.gc(true);
      const records = this.records();
      const analysis = linkProject(records);
      this.linked = { analysis, index: indexGraph(analysis.graph) };
      // Lines are quoted from the version that was linked, not from the disk.
      readSourcesFrom(analysis.graph, (file) => records.fileTexts[file]);
    }
    return this.linked;
  }

  freshness(): Freshness {
    const out: Freshness = { asOf: this.asOf, stale: [], missing: [] };
    for (const [path, file] of this.files) {
      if (file.problem === undefined) continue;
      (file.good ? out.stale : out.missing).push({ file: relative(this.dir, path), reason: file.problem });
    }
    return out;
  }

  private records(): ProjectRecords {
    const records: ProjectRecords = { projectDir: this.dir, treeResults: {}, fileTexts: {}, skipped: [] };
    for (const [path, file] of this.files) {
      if (file.good) {
        records.treeResults[path] = file.good.results;
        records.fileTexts[path] = file.good.text;
      } else {
        records.skipped.push({ file: path, reason: file.problem ?? "" });
      }
    }
    return records;
  }

  /** One look at the disk. False when a file couldn't be read, so look again;
   *  on the last look such a file is kept as a problem instead. */
  private async look(count: () => void, last: boolean): Promise<boolean> {
    // Taken first: everything below reads the disk after this moment.
    const asOf = Date.now();
    const { sourcePaths, packageJsonPaths } = await listProject(this.dir);

    const stamps = new Map<string, string>();
    for (const path of sourcePaths) {
      const stamp = stampOf(path) ?? "gone";
      const known = this.files.get(path);
      if (stamp === "gone" && !last && known?.stamp !== stamp) return false;
      stamps.set(path, stamp);
    }

    // What a specifier means can change without its file changing: a file it
    // could name was added or deleted, or tsconfig or a package.json changed.
    const pathsConfig = await readPathsConfig(this.dir);
    const packages = packageJsonPaths.map((path) => `${path} ${stampOf(path)}`);
    const resolvedFrom = JSON.stringify([sourcePaths, pathsConfig, packages]);
    const meaningsMayDiffer = resolvedFrom !== this.resolvedFrom;
    const resolve = meaningsMayDiffer
      ? specifierResolver(new Set(sourcePaths), pathsConfig, await readWorkspacePackages(packageJsonPaths))
      : this.resolve;

    // Built aside and swapped in at the end, so giving up halfway leaves the
    // last look whole.
    const files = new Map<string, LiveFile>();
    let changed = false;
    for (const [path, stamp] of stamps) {
      const before = this.files.get(path);
      let text = before?.text;
      if (before?.stamp !== stamp) {
        text = await textOf(path);
        if (text === "" && before?.text) {
          await Bun.sleep(EMPTY_SAVE_MS);
          text = await textOf(path);
        }
        if (text === undefined) {
          if (!last) return false;
          // Its last good version stays, as for a file that won't parse.
          files.set(path, { stamp, text: undefined, problem: UNREADABLE, ...(before?.good && { good: before.good }) });
          continue;
        }
      }
      if (text === undefined) { files.set(path, before!); continue; }   // still unreadable
      const file = this.read(path, stamp, text, before, meaningsMayDiffer ? resolve : undefined, resolve);
      if (file.good !== before?.good) { changed = true; count(); }
      files.set(path, file);
    }

    // The order matters too: a build lists nodes in the order it read files.
    const graphFiles = (all: Map<string, LiveFile>) => [...all].filter(([, f]) => f.good).map(([path]) => path).join("\n");
    if (changed || graphFiles(files) !== graphFiles(this.files)) this.linked = undefined;
    this.files = files;
    this.resolve = resolve;
    this.resolvedFrom = resolvedFrom;
    this.asOf = asOf;
    return true;
  }

  /** One file after a look: read again only if its text, or what a specifier in it means, changed. */
  private read(
    path: string, stamp: string, text: string, before: LiveFile | undefined,
    newMeanings: SpecifierResolver | undefined, resolve: SpecifierResolver,
  ): LiveFile {
    const good = before?.good;
    const meansTheSame = (version: Version) =>
      !newMeanings || [...version.resolved].every(([raw, meant]) => newMeanings(raw, path) === meant);

    // The version already read, unless a specifier in it means something else now.
    if (good && good.text === text) {
      return { stamp, text, good: meansTheSame(good) ? good : this.walk(path, text, resolve) };
    }
    if (before && before.text === text && before.problem !== undefined) {
      const kept = !good || meansTheSame(good) ? good : this.walk(path, good.text, resolve);
      return { stamp, text, problem: before.problem, ...(kept && { good: kept }) };
    }
    try {
      return { stamp, text, good: this.walk(path, text, resolve) };
    } catch (error) {
      const kept = !good || meansTheSame(good) ? good : this.walk(path, good.text, resolve);
      return { stamp, text, problem: skippedFile(path, error).reason, ...(kept && { good: kept }) };
    }
  }

  private walk(path: string, text: string, resolve: SpecifierResolver): Version {
    const resolved = new Map<string, string>();
    const results = collectVariables(parseSource(path, text), path, (raw, importer) => {
      const meant = resolve(raw, importer);
      resolved.set(raw, meant);
      return meant;
    });
    return { text, results, resolved };
  }
}
