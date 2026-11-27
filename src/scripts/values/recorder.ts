/**
 * recorder.ts — the recorder that runs inside an app being recorded (a page, a
 * browser extension, a server), as the source of a small module the Vite
 * plugin adds (see vite.ts).
 *
 * It is the same recorder the test run uses (preload.ts), with one difference:
 * the app is a separate program, often in a browser, so instead of writing a
 * file at the end it sends what it saw to vena's collector on this machine
 * (collector.ts), a few hundred milliseconds at a time.
 *
 * Each program that loads it (a tab, the popup, a service worker) is its own
 * "context" with its own counts; the collector adds them up.
 */
import { readFileSync } from "fs";
import { join } from "path";

/** Values previewed per step per context; after that, only counted. */
export const SAMPLES_PER_CONTEXT = 50;

export function recorderSource(endpoint: string): string {
    // preview.ts, as plain JavaScript, so a browser can run it.
    const preview = new Bun.Transpiler({ loader: "ts" })
        .transformSync(readFileSync(join(import.meta.dir, "preview.ts"), "utf8"))
        .replace(/^export\s+/gm, "");
    return `${preview}
const KEY = Symbol.for("vena.value");
if (!globalThis[KEY]) {
  const ENDPOINT = ${JSON.stringify(endpoint)};
  const context = Math.random().toString(36).slice(2, 10);
  const counts = {};
  let samples = [];
  let timer = null;
  const flush = () => {
    timer = null;
    const body = JSON.stringify({ context, counts, samples });
    samples = [];
    try {
      fetch(ENDPOINT, { method: "POST", body, keepalive: true, mode: "cors", headers: { "content-type": "text/plain" } }).catch(() => {});
    } catch {}
  };
  globalThis[KEY] = (id, value) => {
    try {
      const n = (counts[id] = (counts[id] || 0) + 1);
      if (n <= ${SAMPLES_PER_CONTEXT}) samples.push([id, n, Date.now(), preview(value)]);
      if (!timer) timer = setTimeout(flush, 300);
    } catch {}
    return value;
  };
  if (typeof addEventListener === "function") addEventListener("pagehide", flush);
}
`;
}
