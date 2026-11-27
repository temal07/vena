#!/usr/bin/env bun
/**
 * vena-map — the broad picture of a project: where things start, the
 * functions they go through, and where data leaves your code.
 *
 *   vena-map              list where things start, and what each one calls
 *   vena-map --open       open the map as a page in the browser
 *   vena-map --html FILE  write that page to FILE
 *   vena-map --tests      count test files as part of the project
 */
import { tmpdir } from "os";
import { join, resolve } from "path";
import { buildMap, type ProjectMap } from "./build";
import { formatMapHtml } from "./html";

const USAGE = `vena-map — where things start in a project, the functions they go through,
and where data leaves your code.

Usage: vena-map [--open] [--html FILE] [--tests]
  --open        open the map in the browser
  --html FILE   write the map page to FILE
  --tests       include test files`;

function parse(argv: string[]) {
    const out = { open: false, html: undefined as string | undefined, tests: false, help: false, root: process.cwd() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--open") out.open = true;
        else if (a === "--html") out.html = argv[++i];
        else if (a === "--tests") out.tests = true;
        else if (a === "--help" || a === "-h") out.help = true;
        else out.root = resolve(a);
    }
    return out;
}

/** The terminal version: each start and the functions it calls directly. */
export function formatMapText(map: ProjectMap): string {
    const lines: string[] = [];
    for (const s of map.starts) {
        const b = map.boxes[s.box]!;
        lines.push(`${s.kind === "run" ? b.file : s.how}  (${s.kind === "run" ? s.how : `${b.name} · ${b.file}:${b.line}`})`);
        const seen = new Set<string>();
        const outs = new Set<string>();
        for (const step of b.steps) {
            if (step.type === "call" && !seen.has(step.to)) {
                seen.add(step.to);
                const c = map.boxes[step.to]!;
                lines.push(`  → ${c.name}  ${c.file}:${c.line}${step.when ? `  (${step.when.kind === "loop" ? "for" : step.when.kind === "else" ? "unless" : step.when.kind === "catch" ? "on" : "if"} ${step.when.text})` : ""}`);
            } else if (step.type === "exit" && !step.helper) outs.add(step.to);
        }
        if (outs.size) lines.push(`  leaves to: ${[...outs].join(", ")}`);
        lines.push("");
    }
    return lines.join("\n");
}

if (import.meta.main) {
    const args = parse(Bun.argv.slice(2));
    if (args.help) { console.log(USAGE); process.exit(0); }
    const map = buildMap(args.root, { tests: args.tests });
    const count = Object.keys(map.boxes).length;
    console.error(`vena-map: ${map.starts.length} starts, ${count} functions in ${map.files} files (${Math.round(map.ms)}ms).`);
    if (args.open || args.html) {
        const out = args.html ? resolve(args.html) : join(tmpdir(), `vena-map-${Date.now()}.html`);
        await Bun.write(out, formatMapHtml(map));
        console.error(`vena-map: wrote ${out}`);
        if (args.open) {
            const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
            Bun.spawn([opener, out], { stdout: "ignore", stderr: "ignore" }).unref();
        }
    } else {
        console.log(formatMapText(map));
    }
}
