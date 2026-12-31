#!/usr/bin/env bun
/**
 * The live process: holds one folder's graph, keeps it current, and answers
 * every agent working in that folder, so each sees the others' edits and the
 * graph is in memory once. `vena-mcp --live` starts it and talks to it.
 *
 *   bun server.ts FOLDER
 *
 * It ends by itself after IDLE_MS without a question, or when the folder goes.
 */
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, watch, writeSync } from "fs";
import { parseArgs, runTrace } from "../query/cli";
import { isProjectSource } from "../analyse/files";
import { realFolder, socketFor } from "./address";
import { LiveProject, type Freshness } from "./project";

export type Question = { target: string; flags: string[] };
export type Answer = { text: string; failed: boolean };

/** What the output calls the graph, where the command line has a file's path. */
export const LIVE_GRAPH = "the-live-graph";

const IDLE_MS = 30 * 60_000;
/** Edits come in bursts; get ready once they pause. */
const PAUSE_MS = 300;
/** How many files a note names before it only counts. */
const NAMED = 5;

/** The lines above every answer: how current it is, and what it is missing. */
export function freshnessLines({ asOf, stale, missing }: Freshness): string[] {
  const at = new Date(asOf);
  const two = (n: number) => String(n).padStart(2, "0");
  const list = (files: { file: string; reason: string }[]) =>
    files.slice(0, NAMED).map(({ file, reason }) => `${file} (${reason})`).join("; ") + (files.length > NAMED ? `; and ${files.length - NAMED} more` : "");
  return [
    `vena: live graph, with every edit saved up to ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}.`,
    ...(stale.length ? [`vena: stale, because they don't parse right now; their last good version is used: ${list(stale)}.`] : []),
    ...(missing.length ? [`vena: not in the graph, because they have never parsed: ${list(missing)}.`] : []),
  ];
}

/** Answers questions about one folder, one at a time, each after a look at the disk. */
export class LiveAnswers {
  private queue: Promise<unknown> = Promise.resolve();
  readonly project: LiveProject;

  constructor(folder: string) { this.project = new LiveProject(folder); }

  /** Reads and links whatever changed, so the next answer doesn't have to. */
  refresh(): Promise<void> {
    return this.next(async () => {
      await this.project.sync();
      this.project.current();
    });
  }

  answer({ target, flags }: Question): Promise<Answer> {
    return this.next(async () => {
      await this.project.sync();
      const { analysis, index } = this.project.current();
      const lines = [...freshnessLines(this.project.freshness()), ""];
      const code = await runTrace(analysis.graph, index, LIVE_GRAPH, target, parseArgs(["--plain", ...flags]), (line) => lines.push(line));
      return { text: `${lines.join("\n")}\n`, failed: code !== 0 };
    });
  }

  private next<T>(work: () => Promise<T>): Promise<T> {
    const done = this.queue.then(work);
    this.queue = done.catch(() => {});     // one failure doesn't stop the next
    return done;
  }
}

/** Whether something is listening on the socket. */
export async function isUp(socket: string): Promise<boolean> {
  try {
    const connection = await Bun.connect({ unix: socket, socket: { data() {} } });
    connection.end();
    return true;
  } catch {
    return false;
  }
}

/** Takes the folder's lock, or returns false when another process has it. */
async function takeLock(lock: string, socket: string): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      const file = openSync(lock, "wx", 0o600);
      writeSync(file, String(process.pid));
      closeSync(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Held: by a process that is up, by one just starting, or by one that died.
    for (let wait = 0; wait < 20; wait++) {
      if (await isUp(socket)) return false;
      await Bun.sleep(100);
    }
    rmSync(lock, { force: true });
  }
  return false;
}

async function main(): Promise<void> {
  const folder = realFolder(process.argv[2] ?? ".");
  const socket = socketFor(folder);
  const lock = `${socket}.lock`;
  if (!(await takeLock(lock, socket))) return;

  const live = new LiveAnswers(folder);
  let lastAsked = Date.now();
  rmSync(socket, { force: true });
  const server = Bun.serve({
    unix: socket,
    async fetch(request, server) {
      server.timeout(request, 0);           // the first answer waits for the first build
      lastAsked = Date.now();
      try {
        return Response.json(await live.answer(await request.json() as Question));
      } catch (error) {
        return Response.json({ text: `vena: ${(error as Error).message}\n`, failed: true } satisfies Answer);
      }
    },
  });
  const inode = statSync(socket).ino;

  const stop = () => {
    // Only what is still ours: another process may have taken over.
    try { if (readFileSync(lock, "utf8") === String(process.pid)) { rmSync(socket, { force: true }); rmSync(lock, { force: true }); } } catch {}
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setInterval(() => {
    const ours = existsSync(socket) && statSync(socket).ino === inode;
    if (!ours || !existsSync(folder) || Date.now() - lastAsked > IDLE_MS) stop();
  }, 10_000);

  // Only a hint to get ready early; answers look at the disk themselves.
  const refresh = () => live.refresh().catch((error) => console.error(`vena: ${(error as Error).message}`));
  let pause: Timer | undefined;
  try {
    watch(folder, { recursive: true }, (_event, name) => {
      if (name && (!isProjectSource(name) || !/\.([cm]?js|[jt]sx?|json)$/.test(name))) return;
      clearTimeout(pause);
      pause = setTimeout(refresh, PAUSE_MS);
    }).on("error", () => {});
  } catch { /* no watching here: the first answer after an edit does the work */ }
  void refresh();
}

if (import.meta.main) await main();
