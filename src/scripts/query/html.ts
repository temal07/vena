/**
 * html.ts — one trace as a web page: a left-to-right flow diagram, like a
 * workflow in n8n. What the value is made from feeds into it on the left; where
 * it goes fans out to the right (mirrored for `--back`). Click a card to see the
 * code around that line and open it in your editor.
 *
 * The page is one self-contained file: no server, no network, nothing to
 * install. The trace and the code excerpts it needs are embedded as JSON, and
 * everything from the source is put on the page as text, never as markup.
 *
 * It draws the same view.ts answer the terminal layout draws, so the two never
 * disagree about what a trace says.
 */
import { relative } from "path";
import type { Graph, GraphIndex, GraphNode, TraceResult } from "./graph";
import { joinConditions } from "./conditions";
import { buildView, sourceLines, type Hop, type Part } from "./view";
import type { StepValues } from "../values/run";
import { neverText, shortSamples, type ValuesSource } from "../values/display";

export type HtmlOptions = {
    direction: "forward" | "backward";
    tests?: boolean;
    /** The vena-trace target, shown in the page and used for copy-able commands. */
    target: string;
    /** Real values from a test run, by step (see values/run.ts). */
    values?: Map<string, StepValues>;
    /** Where those values came from (tests by default). */
    valuesSource?: ValuesSource;
};

type PageNode = { name: string; kind: string; file: string; path: string; line: number };
type PageHop = {
    key: string; node: PageNode; lead?: string; name: string; where: string; line: number;
    detail?: string; inferred: boolean; conditions: string[];
    repeat?: { label: string; again: boolean }; children: PageHop[];
};
type PagePart = Omit<Part, "node"> & { node: PageNode };
type Excerpt = { from: number; lines: string[] };

/** Lines either side of the one a card points at. */
const CONTEXT = 6;

export function formatHtml(graph: Graph, index: GraphIndex, result: TraceResult, options: HtmlOptions): string {
    const view = buildView(graph, index, result, options);
    if (!view) throw new Error("empty trace");

    const code: Record<string, Excerpt> = {};
    const excerpt = (path: string, line: number) => {
        const key = `${path}:${line}`;
        if (key in code) return;
        const all = sourceLines(path);
        if (!all) return;
        const from = Math.max(1, line - CONTEXT);
        code[key] = { from, lines: all.slice(from - 1, line + CONTEXT) };
    };
    const node = (n: GraphNode, line = n.line): PageNode => {
        excerpt(n.file, line);
        return { name: n.name, kind: n.kind, file: relative(graph.root, n.file), path: n.file, line };
    };
    const hop = (h: Hop): PageHop => ({
        key: h.key,
        node: node(h.node, h.line),
        lead: h.lead,
        name: h.name,
        where: h.where,
        line: h.line,
        detail: h.detail,
        inferred: h.inferred,
        conditions: h.conditions.map((c) => `${c.which}only if ${joinConditions(c.when)}`),
        repeat: h.repeat,
        children: h.children.map(hop),
    });
    const part = (p: Part, i: number): PagePart & { step: string } => ({ ...p, node: node(p.node), step: `part:${i}` });
    const values = options.values && Object.fromEntries([...options.values].map(([step, v]) =>
        [step, v.kind === "recorded" ? { ...v, short: shortSamples(v.samples) } : v]));

    const data = {
        target: options.target,
        direction: view.direction,
        start: node(view.start),
        startDescribe: view.startDescribe,
        startPlace: view.startPlace,
        definition: view.definition,
        madeFrom: view.madeFrom && { ...view.madeFrom, parts: view.madeFrom.parts.map(part) },
        heading: view.heading,
        reach: view.reach,
        testHops: view.testHops,
        hops: view.hops.map(hop),
        depthLimited: view.depthLimited,
        truncated: view.truncated,
        stepCount: view.stepCount,
        code,
        values,
        never: neverText(options.valuesSource ?? "tests"),
        seenIn: options.valuesSource === "app" ? "Seen while you used the app" : "Seen in tests",
    };
    // Safe inside <script>: no `</script>`, and the two line separators JSON
    // allows but JavaScript once didn't.
    const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const title = `${view.start.name} · vena`.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    return PAGE.replace("__TITLE__", title).replace("__DATA__", () => json);
}

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
:root {
  --bg: #f6f7f9; --surface: #ffffff; --surface-2: #f0f2f5; --text: #1b1f24; --muted: #5f6b7a;
  --line: #d5dbe3; --edge: #9aa6b5; --accent: #3b6fe0; --accent-soft: #e6eefc;
  --cond-bg: #fff4d6; --cond-text: #7a5300; --code-hl: #fff4d6; --shadow: 0 1px 2px rgba(16,24,40,.06), 0 1px 3px rgba(16,24,40,.08);
  --ok: #2f9e5b; --ok-text: #1d6b3c;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #111418; --surface: #1a1f26; --surface-2: #222831; --text: #e6e9ee; --muted: #94a0b0;
    --line: #2e3640; --edge: #5b6676; --accent: #7aa2ff; --accent-soft: #1f2b45;
    --cond-bg: #3a2f12; --cond-text: #f3cf73; --code-hl: #3a2f12; --shadow: 0 1px 2px rgba(0,0,0,.4);
    --ok: #3fbf74; --ok-text: #8fe0ae;
  }
}
:root[data-theme="dark"] {
  --bg: #111418; --surface: #1a1f26; --surface-2: #222831; --text: #e6e9ee; --muted: #94a0b0;
  --line: #2e3640; --edge: #5b6676; --accent: #7aa2ff; --accent-soft: #1f2b45;
  --cond-bg: #3a2f12; --cond-text: #f3cf73; --code-hl: #3a2f12; --shadow: 0 1px 2px rgba(0,0,0,.4);
  --ok: #3fbf74; --ok-text: #8fe0ae;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { background: var(--bg); color: var(--text); font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; display: flex; flex-direction: column; overflow: hidden; }
header { padding: 14px 20px 12px; border-bottom: 1px solid var(--line); background: var(--surface); display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; }
header .who { flex: 1 1 360px; min-width: 0; }
header h1 { margin: 0; font-size: 18px; font-weight: 650; display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
header h1 .kind { font-size: 13px; font-weight: 400; color: var(--muted); }
header .def { font-family: var(--mono); font-size: 13px; margin-top: 4px; color: var(--text); overflow-wrap: anywhere; }
header .reach { color: var(--muted); font-size: 13px; margin-top: 6px; }
.tools { display: flex; gap: 6px; align-items: center; }
button, select { font: inherit; font-size: 13px; color: var(--text); background: var(--surface-2); border: 1px solid var(--line); border-radius: 6px; padding: 5px 10px; cursor: pointer; }
button:hover { border-color: var(--edge); }
main { flex: 1; display: flex; min-height: 0; position: relative; }
#viewport { flex: 1; overflow: hidden; position: relative; cursor: grab; touch-action: none; }
#viewport.dragging { cursor: grabbing; }
#stage { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
svg#edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
svg#edges path { fill: none; stroke: var(--edge); stroke-width: 1.5; }
svg#edges path.assumed { stroke-dasharray: 5 4; }
svg#edges path.into-start { stroke: var(--accent); }
.card { position: absolute; width: 260px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; box-shadow: var(--shadow); padding: 9px 11px 10px; cursor: pointer; user-select: none; }
.card:hover { border-color: var(--edge); }
.card.selected { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.card.start { border: 2px solid var(--accent); background: var(--accent-soft); }
.card.assumed { border-style: dashed; }
.card.part { background: var(--surface-2); }
.card .cond { background: var(--cond-bg); color: var(--cond-text); font-family: var(--mono); font-size: 11.5px; border-radius: 5px; padding: 3px 6px; margin: -2px -3px 7px; overflow-wrap: anywhere; }
.card .lead { color: var(--muted); font-size: 12px; }
.card .name { font-weight: 650; font-family: var(--mono); font-size: 13.5px; overflow-wrap: anywhere; }
.card .where { color: var(--muted); font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }
.card .detail { font-family: var(--mono); font-size: 12px; margin-top: 5px; color: var(--text); overflow-wrap: anywhere; }
.card .sub { font-size: 12px; color: var(--muted); margin-top: 5px; overflow-wrap: anywhere; }
.card .sub b { color: var(--text); font-weight: 600; font-family: var(--mono); }
.card .vals { margin-top: 7px; border-left: 2px solid var(--ok); padding: 1px 0 1px 8px; font-family: var(--mono); font-size: 11.5px; color: var(--ok-text); overflow-wrap: anywhere; }
.card .vals .count { color: var(--muted); font-family: system-ui, sans-serif; }
.card .vals.never { border-left-color: var(--line); color: var(--muted); font-family: system-ui, sans-serif; }
aside .vals { margin-top: 10px; }
aside .vals h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; color: var(--muted); }
aside .vals div { font-family: var(--mono); font-size: 12px; color: var(--ok-text); border-left: 2px solid var(--ok); padding: 2px 8px; margin-bottom: 3px; overflow-wrap: anywhere; }
aside .vals.never div { color: var(--muted); border-left-color: var(--line); font-family: system-ui, sans-serif; }
.card .more { display: block; width: 100%; margin-top: 8px; padding: 4px 8px; font-size: 12px; color: var(--accent); background: transparent; border: 1px dashed var(--line); }
.card .more:hover { border-color: var(--accent); }
.badge { display: inline-block; font-size: 11px; border-radius: 999px; padding: 1px 7px; margin-left: 6px; vertical-align: 1px; background: var(--surface-2); color: var(--muted); border: 1px solid var(--line); font-family: system-ui, sans-serif; font-weight: 500; }
.badge.rep { color: var(--accent); border-color: var(--accent); background: transparent; }
.column-label { position: absolute; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.note { position: absolute; color: var(--muted); font-size: 12.5px; }
aside { width: 440px; max-width: 46vw; border-left: 1px solid var(--line); background: var(--surface); display: none; flex-direction: column; min-height: 0; }
aside.open { display: flex; }
aside .head { padding: 14px 16px 10px; border-bottom: 1px solid var(--line); }
aside .head .row { display: flex; justify-content: space-between; gap: 8px; align-items: flex-start; }
aside h2 { margin: 0; font-size: 15px; font-family: var(--mono); overflow-wrap: anywhere; }
aside .path { color: var(--muted); font-size: 12.5px; margin-top: 3px; overflow-wrap: anywhere; }
aside .conds { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
aside .conds div { background: var(--cond-bg); color: var(--cond-text); font-family: var(--mono); font-size: 12px; border-radius: 5px; padding: 3px 7px; overflow-wrap: anywhere; }
aside .actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
aside pre { margin: 0; flex: 1; overflow: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; padding: 10px 0; background: var(--surface); }
aside pre .ln { display: flex; padding-right: 14px; }
aside pre .ln.hl { background: var(--code-hl); }
aside pre .no { width: 52px; flex: none; text-align: right; padding-right: 14px; color: var(--muted); user-select: none; }
aside pre .tx { white-space: pre; }
aside .empty { padding: 16px; color: var(--muted); }
.toast { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); background: var(--text); color: var(--bg); padding: 6px 12px; border-radius: 6px; font-size: 13px; opacity: 0; transition: opacity .2s; pointer-events: none; }
.toast.show { opacity: 1; }
@media (max-width: 700px) {
  header { padding: 12px 16px; }
  aside { position: absolute; inset: auto 0 0 0; width: auto; max-width: none; height: 55%; border-left: 0; border-top: 1px solid var(--line); }
}
</style>
</head>
<body>
<header>
  <div class="who">
    <h1><span id="title"></span><span class="kind" id="kind"></span></h1>
    <div class="def" id="def"></div>
    <div class="reach" id="reach"></div>
  </div>
  <div class="tools">
    <button id="expandAll" title="Open or close every branch">Expand all</button>
    <button id="fit" title="Fit the whole trace on screen">Fit</button>
    <button id="zoomOut" title="Zoom out">&minus;</button>
    <button id="zoomIn" title="Zoom in">+</button>
    <select id="editor" title="Which editor the Open button uses">
      <option value="vscode">VS Code</option>
      <option value="cursor">Cursor</option>
      <option value="windsurf">Windsurf</option>
    </select>
  </div>
</header>
<main>
  <div id="viewport"><div id="stage"><svg id="edges"></svg></div></div>
  <aside id="panel"></aside>
</main>
<div class="toast" id="toast"></div>
<script type="application/json" id="data">__DATA__</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById("data").textContent);
  const backward = data.direction === "backward";
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };

  /* ------------------------------------------------------------ header */
  $("title").textContent = data.start.name;
  $("kind").textContent = data.startDescribe + " · " + data.startPlace;
  $("def").textContent = data.definition ? "= " + data.definition : "";
  $("reach").textContent = data.heading + " · " + data.reach + (data.testHops ? ", +" + data.testHops + " in tests (run with --tests to show them)" : "");

  /* ------------------------------------------------------------- cards */
  const stage = $("stage"), svg = $("edges");
  const cards = [];   // { el, item, kind, parent, children, depth, open }
  const byKey = new Map();
  // Opened to two levels at first; every card with more after it can open it.
  const OPEN_DEPTH = 2;

  /** What a step held in the tests: a few values, or that it never ran. */
  function valuesBox(step) {
    const v = data.values && data.values[step];
    if (!v || v.kind === "missed") return null;
    if (v.kind === "never") return el("div", "vals never", data.never);
    const box = el("div", "vals");
    const shown = v.short.slice(0, 2);
    shown.forEach((s, i) => { if (i) box.append(el("br")); box.append(s); });
    const rest = v.short.length - shown.length;
    box.append(el("span", "count", (rest > 0 ? "  +" + rest + " more" : "") + (v.count > 1 ? "  · " + v.count + " times" : "")));
    return box;
  }

  function card(kind, item, depth, parent) {
    const c = el("div", "card " + kind);
    const step = kind === "hop" ? item.key : kind === "start" ? "start" : item.step;
    const entry = { el: c, item, kind, parent, children: [], depth, open: depth < OPEN_DEPTH, step };
    const vals = valuesBox(step);
    if (kind === "hop") {
      if (item.inferred) c.classList.add("assumed");
      for (const cond of item.conditions) c.append(el("div", "cond", cond));
      if (item.lead) c.append(el("div", "lead", item.lead));
      const name = el("div", "name", item.name);
      if (item.repeat) name.append(el("span", "badge rep", "◆ " + item.repeat.label + (item.repeat.again ? " · same as above" : "")));
      if (item.inferred) name.append(el("span", "badge", "assumed"));
      c.append(name, el("div", "where", item.node.file + ":" + item.line));
      if (item.detail) c.append(el("div", "detail", item.detail));
      if (item.repeat && item.repeat.again) c.append(el("div", "sub", "Continues as shown at ◆ " + item.repeat.label + ". Click to jump there."));
      if (vals) c.append(vals);
      if (item.children.length) {
        const more = el("button", "more");
        const count = (h) => h.children.reduce((n, k) => n + 1 + count(k), 0);
        const total = count(item);
        entry.label = () => {
          more.textContent = entry.open
            ? (backward ? "Hide where this came from" : "Hide what comes next")
            : "Show " + total + " more step" + (total === 1 ? "" : "s");
        };
        entry.label();
        more.addEventListener("click", (ev) => {
          ev.stopPropagation();
          entry.open = !entry.open;
          layout(entry);
          if (entry.open) bringIntoView([entry, ...entry.children]);
        });
        c.append(more);
      }
    } else if (kind === "start") {
      c.append(el("div", "lead", data.startDescribe), el("div", "name", data.start.name), el("div", "where", data.startPlace));
      if (data.definition) c.append(el("div", "detail", "= " + data.definition));
      if (vals) c.append(vals);
    } else if (kind === "part") {
      c.append(el("div", "name", item.name), el("div", "where", item.describe + "  " + item.node.file + ":" + item.node.line));
      if (item.at) c.append(el("div", "sub", "passed in at " + item.at));
      if (item.own) c.append(el("div", "detail", "= " + item.own));
      if (item.feeders.length) {
        const sub = el("div", "sub");
        sub.append(item.feedersLabel + " ");
        item.feeders.forEach((f, i) => {
          if (i) sub.append(" · ");
          sub.append(el("b", null, f.name), " " + f.line + (f.holds ? " = " + f.holds : ""));
        });
        if (item.moreFeeders) sub.append(" · +" + item.moreFeeders + " more");
        if (item.feedersInTests) sub.append(" · +" + item.feedersInTests + " in tests");
        c.append(sub);
      }
      if (vals) c.append(vals);
    }
    c.addEventListener("click", (ev) => { ev.stopPropagation(); select(entry); });
    stage.append(c);
    cards.push(entry);
    if (parent) parent.children.push(entry);
    return entry;
  }

  const start = card("start", data.start, 0, null);
  start.open = true;
  const parts = (data.madeFrom ? data.madeFrom.parts : []).map((p) => card("part", p, -1, null));
  (function add(hops, parent, depth) {
    for (const h of hops) {
      const entry = card("hop", h, depth, parent);
      if (h.repeat && !h.repeat.again) byKey.set(h.repeat.label, entry);
      add(h.children, entry, depth + 1);
    }
  })(data.hops, start, 1);

  /* ------------------------------------------------------------ layout */
  // Each visible card gets a vertical band tall enough for itself and the
  // open branch after it; it sits centred in its band, its children stacked
  // inside it. Laid out again whenever a branch opens or closes.
  const COL = 260, GAP_X = 90, GAP_Y = 18, PAD = 40, TOP = PAD + 24;
  const NS = "http://www.w3.org/2000/svg";
  let width = 0, height = 0, extras = [];
  const shown = (c) => c.kind !== "hop" || (c.parent.open && shown(c.parent));
  const kidsOf = (c) => (c.open ? c.children : []);

  function layout(anchor) {
    const before = anchor && { x: anchor.x, y: anchor.y };
    for (const c of cards) c.el.style.display = shown(c) ? "" : "none";
    for (const c of cards) { if (c.label) c.label(); if (shown(c)) c.h = c.el.offsetHeight; }
    const visible = cards.filter(shown);

    const band = (c) => {
      const kids = kidsOf(c);
      const sum = kids.reduce((s, k) => s + band(k), 0) + Math.max(0, kids.length - 1) * GAP_Y;
      return (c.band = Math.max(c.h, sum));
    };
    band(start);
    const partsHeight = parts.reduce((s, p) => s + p.h, 0) + Math.max(0, parts.length - 1) * GAP_Y;
    const total = Math.max(start.band, partsHeight);
    const place = (c, top) => {
      c.y = top + (c.band - c.h) / 2;
      const kids = kidsOf(c);
      const sum = kids.reduce((s, k) => s + k.band, 0) + Math.max(0, kids.length - 1) * GAP_Y;
      let y = top + (c.band - sum) / 2;
      for (const k of kids) { place(k, y); y += k.band + GAP_Y; }
    };
    place(start, TOP + (total - start.band) / 2);
    let py = TOP + (total - partsHeight) / 2;
    for (const p of parts) { p.y = py; py += p.h + GAP_Y; }

    const maxDepth = visible.reduce((m, c) => Math.max(m, c.depth), 0);
    const firstCol = parts.length ? -1 : 0;
    const columns = maxDepth - firstCol + 1;
    const colX = (depth) => PAD + (backward ? columns - 1 - (depth - firstCol) : depth - firstCol) * (COL + GAP_X);
    for (const c of visible) { c.x = colX(c.depth); c.el.style.left = c.x + "px"; c.el.style.top = c.y + "px"; }
    width = PAD * 2 + columns * COL + (columns - 1) * GAP_X;
    height = TOP + total + PAD;

    // Column labels and notes.
    for (const e of extras) e.remove();
    extras = [];
    const put = (cls, text, x, y) => { const n = el("div", cls, text); n.style.left = x + "px"; n.style.top = y + "px"; stage.append(n); extras.push(n); };
    if (parts.length) put("column-label", data.madeFrom.heading, colX(-1), PAD);
    put("column-label", "the value", colX(0), PAD);
    if (data.hops.length) put("column-label", data.heading.toLowerCase(), colX(1), PAD);
    else put("note", "It isn't passed on anywhere vena can see.", colX(1), start.y + start.h / 2 - 9);
    const notes = [];
    if (data.depthLimited) notes.push("Some paths go further. Run again with --depth 12 to follow them.");
    if (data.truncated) notes.push("Stopped at " + data.stepCount + " steps. Run again with --max " + data.stepCount * 2 + " to see the rest.");
    notes.forEach((t, i) => put("note", t, PAD, height + i * 20));
    height += notes.length * 20 + (notes.length ? PAD / 2 : 0);

      // Edges: from the right edge of one card into the left edge of the next.
    svg.replaceChildren();
    svg.setAttribute("width", width); svg.setAttribute("height", height);
    stage.style.width = width + "px"; stage.style.height = height + "px";
    const curve = (a, b, cls) => {
      const left = a.x < b.x ? a : b, right = a.x < b.x ? b : a;
      const x1 = left.x + COL, y1 = left.y + left.h / 2, x2 = right.x, y2 = right.y + right.h / 2, mid = (x1 + x2) / 2;
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", "M" + x1 + "," + y1 + " C" + mid + "," + y1 + " " + mid + "," + y2 + " " + x2 + "," + y2);
      if (cls) p.setAttribute("class", cls);
      svg.append(p);
      // Data flows left to right either way: forward, from the value out;
      // backward, from the sources into the value.
      const ax = x2, ay = y2, dir = -1;
      const head = document.createElementNS(NS, "path");
      head.setAttribute("d", "M" + (ax + dir * 7) + "," + (ay - 4) + " L" + ax + "," + ay + " L" + (ax + dir * 7) + "," + (ay + 4));
      if (cls) head.setAttribute("class", cls);
      svg.append(head);
    };
    for (const p of parts) curve(p, start, "into-start");
    for (const c of visible) if (c.parent) curve(c.parent, c, c.item.inferred ? "assumed" : "");

    // Keep the card that was clicked where it was on screen.
    if (before) { tx += (before.x - anchor.x) * scale; ty += (before.y - anchor.y) * scale; apply(); }
  }

  const expandAll = $("expandAll");
  const allOpen = () => cards.every((c) => !c.children.length || c.open);
  expandAll.onclick = () => {
    const open = !allOpen();
    for (const c of cards) if (c.kind === "hop") c.open = open || c.depth < OPEN_DEPTH;
    layout(start);
    expandAll.textContent = allOpen() ? "Collapse" : "Expand all";
  };
  /** Open every branch on the way to c, so it can be shown. */
  const reveal = (c) => { for (let p = c.parent; p; p = p.parent) p.open = true; };

  /* ------------------------------------------------------ pan and zoom */
  const vp = $("viewport");
  var scale = 1, tx = 0, ty = 0;
  const apply = () => { stage.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scale + ")"; };
  const fit = () => {
    const s = Math.min(1, (vp.clientWidth - 20) / width, (vp.clientHeight - 20) / height);
    scale = Math.max(0.25, s);
    tx = Math.max(10, (vp.clientWidth - width * scale) / 2);
    ty = Math.max(10, (vp.clientHeight - height * scale) / 2);
    apply();
  };
  const zoom = (factor, cx = vp.clientWidth / 2, cy = vp.clientHeight / 2) => {
    const next = Math.min(2.5, Math.max(0.2, scale * factor));
    tx = cx - (cx - tx) * (next / scale); ty = cy - (cy - ty) * (next / scale); scale = next; apply();
  };
  $("fit").onclick = fit;
  $("zoomIn").onclick = () => zoom(1.2);
  $("zoomOut").onclick = () => zoom(1 / 1.2);
  vp.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = vp.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    else { tx -= e.deltaX; ty -= e.deltaY; apply(); }
  }, { passive: false });
  let drag = null;
  vp.addEventListener("pointerdown", (e) => { if (e.target.closest(".card")) return; drag = { x: e.clientX - tx, y: e.clientY - ty }; vp.classList.add("dragging"); vp.setPointerCapture(e.pointerId); });
  vp.addEventListener("pointermove", (e) => { if (!drag) return; tx = e.clientX - drag.x; ty = e.clientY - drag.y; apply(); });
  vp.addEventListener("pointerup", () => { drag = null; vp.classList.remove("dragging"); });
  vp.addEventListener("click", (e) => { if (!e.target.closest(".card")) select(null); });

  /* ------------------------------------------------------------- panel */
  const panel = $("panel");
  const editorSel = $("editor");
  editorSel.value = store.get("vena.editor") || "vscode";
  editorSel.onchange = () => store.set("vena.editor", editorSel.value);
  const toast = (text) => { const t = $("toast"); t.textContent = text; t.classList.add("show"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), 1400); };
  const copy = (text) => {
    const done = () => toast("Copied: " + text);
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => fallback());
    else fallback();
    function fallback() { const a = el("textarea"); a.value = text; document.body.append(a); a.select(); try { document.execCommand("copy"); done(); } catch {} a.remove(); }
  };
  let selected = null;
  function select(entry) {
    if (selected) selected.el.classList.remove("selected");
    selected = entry;
    if (!entry) { panel.classList.remove("open"); return; }
    if (entry.kind === "hop" && entry.item.repeat && entry.item.repeat.again && byKey.has(entry.item.repeat.label)) {
      const target = byKey.get(entry.item.repeat.label);
      reveal(target); layout(entry);
      return select(target), center(target);
    }
    entry.el.classList.add("selected");
    const node = entry.kind === "start" ? data.start : entry.item.node;
    const line = entry.kind === "hop" ? entry.item.line : node.line;
    panel.replaceChildren();
    const head = el("div", "head"), row = el("div", "row");
    const titles = el("div");
    titles.append(el("h2", null, entry.kind === "hop" ? entry.item.name : entry.kind === "part" ? entry.item.name : data.start.name));
    titles.append(el("div", "path", node.kind + " · " + node.file + ":" + line));
    const close = el("button", null, "Close"); close.onclick = () => select(null);
    row.append(titles, close); head.append(row);
    const conds = entry.kind === "hop" ? entry.item.conditions : [];
    if (conds.length) { const box = el("div", "conds"); for (const c of conds) box.append(el("div", null, c)); head.append(box); }
    const v = data.values && data.values[entry.step];
    if (v && v.kind === "recorded") {
      const box = el("div", "vals");
      box.append(el("h3", null, data.seenIn + " · " + v.count + (v.count === 1 ? " time" : " times") + (v.samples.length > 1 ? ", " + v.samples.length + " different" : "")));
      for (const s of v.samples) box.append(el("div", null, s));
      head.append(box);
    } else if (v && v.kind === "never") {
      const box = el("div", "vals never"); box.append(el("div", null, data.never.charAt(0).toUpperCase() + data.never.slice(1) + ".")); head.append(box);
    } else if (v && v.kind === "missed") {
      const box = el("div", "vals never"); box.append(el("div", null, "Couldn't watch this step: " + v.why)); head.append(box);
    }
    const actions = el("div", "actions");
    const open = el("button", null, "Open in editor");
    open.onclick = () => { location.href = editorSel.value + "://file" + encodeURI(node.path) + ":" + line; };
    const fwd = el("button", null, "Copy: trace from here");
    const address = node.file + ":" + node.line + ":" + node.name;
    fwd.onclick = () => copy("vena-trace " + address + " --open");
    const back = el("button", null, "Copy: where it came from");
    back.onclick = () => copy("vena-trace " + address + " --back --open");
    actions.append(open, fwd, back); head.append(actions);
    panel.append(head);
    const ex = data.code[node.path + ":" + line];
    if (ex) {
      const pre = el("pre");
      ex.lines.forEach((text, i) => {
        const no = ex.from + i, ln = el("div", "ln" + (no === line ? " hl" : ""));
        ln.append(el("span", "no", String(no)), el("span", "tx", text));
        pre.append(ln);
      });
      panel.append(pre);
      panel.classList.add("open");
      const hl = pre.querySelector(".hl"); if (hl) pre.scrollTop = hl.offsetTop - pre.clientHeight / 2;
    } else {
      panel.append(el("div", "empty", "The source file couldn't be read."));
      panel.classList.add("open");
    }
  }
  /** Slide just enough that these cards are on screen, the first one winning
   *  when they can't all fit. */
  function bringIntoView(list) {
    const M = 24;
    const left = Math.min(...list.map((c) => c.x)), right = Math.max(...list.map((c) => c.x + COL));
    const top = Math.min(...list.map((c) => c.y)), bottom = Math.max(...list.map((c) => c.y + c.h));
    const w = vp.clientWidth, h = vp.clientHeight;
    if (right * scale + tx > w - M) tx = w - M - right * scale;
    if (left * scale + tx < M) tx = M - left * scale;
    if (bottom * scale + ty > h - M) ty = h - M - bottom * scale;
    if (top * scale + ty < M) ty = M - top * scale;
    const first = list[0];
    if (first.x * scale + tx < M) tx = M - first.x * scale;
    if (first.y * scale + ty < M) ty = M - first.y * scale;
    apply();
  }
  function center(entry) {
    tx = vp.clientWidth / 2 - (entry.x + COL / 2) * scale;
    ty = vp.clientHeight / 2 - (entry.y + entry.h / 2) * scale;
    apply();
  }
  addEventListener("keydown", (e) => { if (e.key === "Escape") select(null); });

  // Open at normal size with the value in view: readable first. A trace that
  // already fits is centred; a bigger one starts at its left edge (its right
  // edge for --back), level with the value. Fit shows the whole thing.
  layout();
  const home = () => {
    if (width <= vp.clientWidth && height <= vp.clientHeight) return fit();
    scale = 1;
    tx = backward ? vp.clientWidth - width + 10 : 10;
    ty = vp.clientHeight / 2 - (start.y + start.h / 2);
    apply();
  };
  home();
})();
</script>
</body>
</html>
`;
