#!/usr/bin/env bun
/**
 * vena-flow — the big picture of a codebase, in the browser: its main parts,
 * the data that moves between them, and where data comes in and goes out.
 *
 *   vena-flow [folder]     open the picture (default: the current folder),
 *                          and answer questions asked on it until Ctrl+C
 *   vena-flow --html FILE  write the page to FILE instead of opening it
 */
import { existsSync, realpathSync, statSync } from "fs";
import { basename, resolve } from "path";
import { buildOverview } from "./build";
import { formatOverviewHtml } from "./html";
import { serveOverview } from "./serve";

const USAGE = `vena-flow — the big picture of a codebase: its main parts, the data that moves
between them, and where data comes in and goes out. Opens in your browser, where
you can ask questions about the code. Your own Claude Code answers them, which
counts towards your Claude usage. Keep this running while you ask.

Usage: vena-flow [folder] [--model NAME] [--html FILE]
  [folder]      the project to show (default: the current folder)
  --model NAME  the Claude model that answers (default: sonnet)
  --html FILE   write the page to FILE instead, without the question box`;

function fail(message: string): never {
    console.error(`vena-flow: ${message}\n${USAGE}`);
    process.exit(1);
}

const args = Bun.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) { console.log(USAGE); process.exit(0); }
let html: string | undefined, model: string | undefined, folder: string | undefined;
for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--html") html = args[++i] ?? fail("--html needs a file");
    else if (arg === "--model") model = args[++i] ?? fail("--model needs a name");
    else if (arg.startsWith("-")) fail(`unknown option ${arg}`);
    else if (folder !== undefined) fail("one folder at a time");
    else folder = arg;
}
const given = resolve(folder ?? ".");
if (!existsSync(given) || !statSync(given).isDirectory()) fail(`no folder at ${given}`);
const root = realpathSync(given);

console.error(`vena-flow: reading ${basename(root)}…`);
const started = performance.now();
const overview = await buildOverview(root);
if (overview.files === 0) fail(`no TypeScript or JavaScript files in ${root}`);
console.error(`vena-flow: ${overview.files} files in ${overview.parts.length} parts, ${((performance.now() - started) / 1000).toFixed(1)}s.`);
if (html !== undefined) {
    const out = resolve(html);
    await Bun.write(out, formatOverviewHtml(overview));
    console.error(`vena-flow: wrote ${out}`);
} else {
    const { url } = serveOverview(overview, { model });
    const command = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
    try { Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }).unref(); } catch { /* no browser here: the address below is enough */ }
    console.error(`vena-flow: open at ${url}\nvena-flow: ask questions on the page. Press Ctrl+C here to stop.`);
}
