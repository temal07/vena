/**
 * html.ts — the broad map as one page you open in a browser: where things
 * start on the left, the flow of the chosen start in the middle, and the
 * clicked box (what it takes, what it calls, where data leaves, its code) on
 * the right. Self-contained: the map and the code it shows are inside it.
 */
import { readFileSync } from "fs";
import { basename, join } from "path";
import type { ProjectMap } from "./build";

const MAX_CODE_LINES = 60;

export function formatMapHtml(map: ProjectMap): string {
    const code: Record<string, { from: number; lines: string[]; cut: number }> = {};
    const cache = new Map<string, string[]>();
    for (const box of Object.values(map.boxes)) {
        let lines = cache.get(box.file);
        if (!lines) {
            try { lines = readFileSync(join(map.root, box.file), "utf8").split("\n"); } catch { lines = []; }
            cache.set(box.file, lines);
        }
        const from = box.kind === "file" ? 1 : box.line;
        const to = box.kind === "file" ? lines.length : box.endLine;
        const slice = lines.slice(from - 1, Math.min(to, from - 1 + MAX_CODE_LINES));
        code[box.id] = { from, lines: slice, cut: Math.max(0, to - from + 1 - slice.length) };
    }
    const project = basename(map.root);
    const data = JSON.stringify({ project, root: map.root, files: map.files, starts: map.starts, boxes: map.boxes, code })
        // Inside a <script>, `</script>` in a string would end it.
        .replace(/</g, "\\u003c");
    const page = readFileSync(join(import.meta.dir, "page.html"), "utf8");
    return page.replace("__TITLE__", `${project} · Vena map`).replace("/*__MAP__*/null", () => data);
}
