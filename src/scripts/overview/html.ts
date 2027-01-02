/** html.ts — the overview as one page for the browser, with everything it shows inside it. */
import { readFileSync } from "fs";
import { basename, join } from "path";
import type { Overview } from "./build";

/** `ask` adds the question box, which only works on a page served by serve.ts. */
export function formatOverviewHtml({ partOf: _, ...overview }: Overview, { ask = false } = {}): string {
    const project = basename(overview.root);
    const data = JSON.stringify({ project, ask, ...overview })
        // Inside a <script>, `</script>` in a string would end it.
        .replace(/</g, "\\u003c");
    const page = readFileSync(join(import.meta.dir, "page.html"), "utf8");
    const title = project.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
    return page.replace("__TITLE__", () => `${title} · Vena flow`).replace("/*__FLOW__*/null", () => data);
}
