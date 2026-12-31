/** Asks a folder's live process, starting it when there is none. */
import { spawn } from "child_process";
import { closeSync, openSync } from "fs";
import { join } from "path";
import { realFolder, socketFor } from "./address";
import { isUp, type Answer, type Question } from "./server";

const START_MS = 15_000;

async function connect(folder: string): Promise<string> {
  const socket = socketFor(folder);
  if (await isUp(socket)) return socket;
  // On its own, so it outlives the agent that happened to ask first.
  const log = openSync(`${socket}.log`, "w", 0o600);
  spawn(process.execPath, [join(import.meta.dir, "server.ts"), folder], { detached: true, stdio: ["ignore", log, log] }).unref();
  closeSync(log);
  for (const until = Date.now() + START_MS; Date.now() < until;) {
    if (await isUp(socket)) return socket;
    await Bun.sleep(50);
  }
  throw new Error(`the live process for ${folder} didn't start; see ${socket}.log`);
}

/** One answer from the folder's live graph, which includes every edit saved before this call. */
export async function askLive(dir: string, question: Question, timeoutMs: number): Promise<Answer> {
  const folder = realFolder(dir);
  for (let tries = 0; ; tries++) {
    const socket = await connect(folder);
    try {
      const response = await fetch("http://vena/", {
        unix: socket, method: "POST", body: JSON.stringify(question), signal: AbortSignal.timeout(timeoutMs),
      });
      return await response.json() as Answer;
    } catch (error) {
      if ((error as Error).name === "TimeoutError") {
        return { text: `vena: no answer after ${timeoutMs / 1000} s. The graph may still be building; ask again.`, failed: true };
      }
      if (tries > 0) throw error;          // it was just ending; start another, once
    }
  }
}
