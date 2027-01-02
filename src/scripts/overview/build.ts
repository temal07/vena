/**
 * build.ts — the big picture of a project, for `vena-flow`: a handful of main
 * parts, the data that moves between them, and the outside code that data
 * comes in from and goes out to.
 *
 * Everything is counted from Vena's graph, so an arrow is data that moves
 * (an argument, a result, a shared value), not merely a call or an import.
 * The choices are rules about any project, never lists of names:
 *
 *   project  what git keeps, without the tests. A folder with a package.json
 *            of its own that the rest never uses is another project that
 *            happens to live here (a benchmark, an example), so it is set
 *            aside — unless the root lists it among its packages.
 *   parts    folders. The biggest is opened into its own folders until there
 *            are about MAX_PARTS; what is small is put together.
 *   outside  a package some package.json asks for, a module of Node, or a
 *            global the runtime has and the language doesn't. Data goes out in
 *            a call whose result nothing uses (`logger.info(x)`), and comes in
 *            when it is waited for (`await db.find()`) or read off the runtime
 *            (`process.env`). A call that hands back what it makes of its
 *            arguments (`path.join(a, b)`) is neither: that is a tool.
 */
import { existsSync, readFileSync } from "fs";
import { builtinModules } from "module";
import { join, relative } from "path";
import { runInNewContext } from "vm";
import { linkProject, readProject } from "../analyse";
import { isTestFile } from "../analyse/files";
import { BUILTIN_METHODS, KNOWN_GLOBALS } from "../globals";
import type { GraphEdge, GraphNode } from "../types";

/** More boxes than this is no longer a picture you take in at a glance. */
export const MAX_PARTS = 9;
/** Below this share of the code a folder is put together with other small ones. */
const SMALL = 0.03;
/** A part is opened while it is more than this share of the code. */
const LARGE = 0.12;
/** A box for less than this share is put with everything else. */
const TINY = 0.01;
/** Names and examples kept per arrow. */
const MAX_NAMES = 12;
const MAX_EXAMPLES = 12;

export type Part = {
    /** The folder, relative to the project; with `/*` for the small ones of a
     *  folder put together, and `/.` for the files directly in it. */
    id: string;
    name: string;
    files: number;
    lines: number;
    /** What is in it: folders, or files when it has none, biggest first. */
    inside: { name: string; files: number }[];
};

export type Example = { file: string; line: number; code: string; what: string; into: string; guessed: boolean };

/** Data moving one way between two parts. */
export type Flow = {
    from: string;
    to: string;
    /** How many different values move. */
    count: number;
    /** How many of them are results handed back, rather than values passed on. */
    results: number;
    /** Every one went through a call Vena couldn't see into. */
    guessed: boolean;
    /** How many of `count` did. */
    guesses: number;
    /** What moves, most common first: a parameter's name (or the property of
     *  it that is filled in), or `f()` for a result. */
    names: { name: string; count: number }[];
    examples: Example[];
};

/** Code that isn't the project's: a package, a module of Node, a global of the runtime. */
export type Outside = {
    name: string;
    /** How many values come in from it to each part, and go out to it. */
    gives: Record<string, number>;
    takes: Record<string, number>;
    examples: { part: string; way: "in" | "out"; file: string; line: number; code: string }[];
};

export type Overview = {
    root: string;
    parts: Part[];
    /** Which part each file is in, both as paths and ids from the root. */
    partOf: Map<string, string>;
    flows: Flow[];
    outside: Outside[];
    files: number;
    lines: number;
    /** Left out of the picture, and why. */
    aside: { name: string; files: number; why: string }[];
    /** Imports that name neither a file here nor a package any package.json
     *  asks for, most used first: flow through them is missing. */
    unfollowed: { name: string; imports: number }[];
    /** Files that couldn't be parsed. */
    skipped: { file: string; reason: string }[];
};

/* ------------------------------------------------------------ the project */

/** Tests, and the other names they go by: `x.e2e.ts`, `x.e2e-spec.ts`, `x.integration-test.ts`. */
export const isTest = (file: string) => isTestFile(file) || /\.([\w-]+-)?(test|spec|e2e)\.[cm]?[jt]sx?$/.test(file);

/** Whether git keeps a path; every path, outside a git checkout or in a folder git ignores. */
function keptByGit(root: string): (path: string) => boolean {
    let git;
    try { git = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, stderr: "ignore" }); }
    catch { return () => true; }        // no git on this computer
    if (git.exitCode !== 0) return () => true;
    const files = new Set(git.stdout.toString().split("\0").filter(Boolean));
    if (files.size === 0) return () => true;
    return (path) => files.has(relative(root, path));
}

/** The folders the root lists as its packages (`packages/*`), as npm, yarn, bun and pnpm write them. */
export function workspaceGlobs(packageJson: string | undefined, pnpm: string | undefined): string[] {
    const globs: string[] = [];
    try {
        const listed = JSON.parse(packageJson ?? "{}").workspaces;
        for (const glob of Array.isArray(listed) ? listed : listed?.packages ?? []) if (typeof glob === "string") globs.push(glob);
    } catch { /* not readable: lists nothing */ }
    let inPackages = false;
    for (const line of (pnpm ?? "").split("\n")) {
        if (/^\S/.test(line) && !line.startsWith("-") && !line.startsWith("#")) inPackages = /^packages\s*:/.test(line);
        const item = inPackages ? /^\s*-\s*(['"]?)([^'"#]+?)\1\s*(#.*)?$/.exec(line)?.[2] : undefined;
        if (item) globs.push(item);
    }
    return globs.map((glob) => glob.replace(/^\.\//, "").replace(/\/$/, ""));
}

/** Whether a folder is one of the listed packages; `!` takes one out again. */
export function isListed(folder: string, globs: string[]): boolean {
    let listed = false;
    for (const glob of globs) {
        const out = glob.startsWith("!");
        if (new Bun.Glob(out ? glob.slice(1) : glob).match(folder)) listed = !out;
    }
    return listed;
}

const textOf = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

const folderOf = (file: string) => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
const isIn = (file: string, folder: string) => folder === "" || file.startsWith(`${folder}/`);

/** Folders that are projects of their own: see `project` at the top. */
export function ownProjects(files: string[], packageFolders: string[], uses: { from: string; to: string }[]): string[] {
    const own = packageFolders.filter((folder) => folder !== "" && !uses.some((u) => isIn(u.to, folder) && !isIn(u.from, folder)));
    // Nothing would be left: then these are the project.
    return files.some((file) => !own.some((folder) => isIn(file, folder))) ? own : [];
}

/* -------------------------------------------------------------- the parts */

type Sized = { file: string; lines: number };
type Piece = { folder: string; kind: "folder" | "small" | "files"; files: Sized[] };

const size = (files: Sized[]) => files.reduce((sum, f) => sum + f.lines, 0);

/** A folder as its folders, and the files directly in it. Folders holding
 *  nothing but one folder are stepped through. */
function open(folder: string, files: Sized[]): Piece[] {
    for (;;) {
        const groups = new Map<string, Sized[]>();
        const direct: Sized[] = [];
        for (const f of files) {
            const rest = folder ? f.file.slice(folder.length + 1) : f.file;
            if (!rest.includes("/")) { direct.push(f); continue; }
            const name = `${folder ? `${folder}/` : ""}${rest.slice(0, rest.indexOf("/"))}`;
            (groups.get(name) ?? groups.set(name, []).get(name)!).push(f);
        }
        if (groups.size === 1 && direct.length === 0) { folder = [...groups.keys()][0]!; continue; }
        return [
            ...[...groups].map(([name, own]): Piece => ({ folder: name, kind: "folder", files: own })),
            ...(direct.length ? [{ folder, kind: "files" as const, files: direct }] : []),
        ];
    }
}

/** The project in at most MAX_PARTS pieces, biggest first. */
export function splitParts(files: Sized[], max = MAX_PARTS): Piece[] {
    const total = size(files) || 1;
    let pieces: Piece[] = [{ folder: "", kind: "folder", files }];
    const whole = new Set<Piece>();       // no use opening these
    for (;;) {
        const next = pieces.filter((p) => p.kind === "folder" && !whole.has(p) && (pieces.length === 1 || size(p.files) > LARGE * total))
            .sort((a, b) => size(b.files) - size(a.files))[0];
        if (!next) break;
        const inner = open(next.folder, next.files).sort((a, b) => size(b.files) - size(a.files));
        // Leave the other large folders room to open too, but never so much
        // that this one can't show its own main folders.
        const others = pieces.filter((p) => p !== next && p.kind === "folder" && !whole.has(p) && size(p.files) > LARGE * total).length;
        const free = max - (pieces.length - 1);
        const room = Math.max(Math.min(free, 4), free - 2 * others);
        let big = inner.filter((p) => size(p.files) >= SMALL * total);
        let small = inner.filter((p) => !big.includes(p));
        if (big.length + (small.length ? 1 : 0) > room) {
            big = big.slice(0, room - 1);
            small = inner.filter((p) => !big.includes(p));
        }
        // Opening it has to show something: at least two things worth a box.
        if (big.length < 2) {
            if (pieces.length > 1 || big.length === 0 || big[0]!.kind !== "folder") { whole.add(next); continue; }
        }
        const rest: Piece[] = small.length === 1 ? small
            : small.length ? [{ folder: commonFolder(small), kind: "small", files: small.flatMap((p) => p.files) }] : [];
        pieces = [...pieces.filter((p) => p !== next), ...big, ...rest];
    }
    const tiny = pieces.filter((p) => size(p.files) < TINY * total);
    const rest = pieces.find((p) => p.kind === "small" && p.folder === "");
    if (rest && !tiny.includes(rest)) tiny.push(rest);
    if (tiny.length > 1) pieces = [...pieces.filter((p) => !tiny.includes(p)), { folder: "", kind: "small", files: tiny.flatMap((p) => p.files) }];
    return pieces.sort((a, b) => size(b.files) - size(a.files));
}

/** The folder the pieces were opened from. */
function commonFolder(pieces: Piece[]): string {
    const own = pieces.find((p) => p.kind === "files");
    return own ? own.folder : folderOf(pieces[0]!.folder);
}

const idOf = (p: Piece) => p.kind === "folder" ? p.folder : `${p.folder || "."}/${p.kind === "small" ? "*" : "."}`;

/** Small folders put together go by the biggest two: `lib, ui + 2 more`. */
function whatIsIn(p: Piece): string {
    const inner = open(p.folder, p.files).filter((q) => q.kind === "folder").sort((a, b) => size(b.files) - size(a.files)).map((q) => q.folder.split("/").pop()!);
    return inner.slice(0, 2).join(", ") + (inner.length > 2 ? ` + ${inner.length - 2} more` : "");
}

/** The last folder's name, or two when two parts share it (`web/lib`, `api/lib`). */
function nameParts(pieces: Piece[]): Map<Piece, string> {
    const last = (p: Piece, n: number) => p.folder.split("/").slice(-n).join("/");
    const names = new Map<Piece, string>();
    for (const p of pieces) {
        const clash = pieces.some((q) => q !== p && q.kind === "folder" && last(q, 1) === last(p, 1));
        const folder = last(p, clash ? 2 : 1);
        names.set(p, p.kind === "folder" ? folder || "everything"
            : p.kind === "small" ? (folder ? whatIsIn(p) : "everything else")
            : folder ? `${folder} files` : "top-level files");
    }
    return names;
}

/* ------------------------------------------------------------ the outside */

/** What the language itself has, asked of a realm with nothing added to it. */
const LANGUAGE = new Set<string>(runInNewContext("Object.getOwnPropertyNames(globalThis)"));
/** A global that comes with the runtime (`fetch`, `process`), not the language (`Map`). */
const isRuntime = (name: string) => KNOWN_GLOBALS.has(name) && !LANGUAGE.has(name) && !BUILTIN_METHODS.has(name);

/** They are handed a time or a handle, not data that leaves. */
const TIMERS = new Set(["setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "require"]);

/** `@prisma/client/edge` → `@prisma/client`; `node:fs/promises` → `fs`. */
export function packageOf(source: string): string {
    const parts = source.replace(/^node:/, "").split("/");
    return source.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** Every package the project's package.json files ask for, but not its own
 *  packages: an import of one that reached no file is a link Vena missed. */
function dependencies(root: string, folders: string[]): Set<string> {
    const asked = new Set<string>(), own = new Set<string>();
    for (const folder of folders) {
        let json: any;
        try { json = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")); } catch { continue; }
        if (typeof json?.name === "string" && folder !== root) own.add(json.name);
        for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
            for (const name of Object.keys(json?.[field] ?? {})) asked.add(name);
        }
    }
    return new Set([...asked].filter((name) => !own.has(name)));
}

/* --------------------------------------------------------------- building */

export async function buildOverview(root: string): Promise<Overview> {
    const inGit = keptByGit(root);
    let tests = 0;
    const records = await readProject(root, (path) => {
        if (!inGit(path)) return false;
        if (!isTest(relative(root, path))) return true;
        tests++;
        return false;
    });
    const packageFolders = new Set<string>();
    for (const file of Object.keys(records.treeResults)) {
        for (let folder = folderOf(relative(root, file)); folder; folder = folderOf(folder)) packageFolders.add(folder);
    }
    const withPackage = [...packageFolders].filter((folder) => existsSync(join(root, folder, "package.json")));
    const { graph } = linkProject(records);
    const rel = (file: string) => relative(root, file);
    const byId = new Map<string, GraphNode>(graph.nodes.map((node) => [node.id, node]));

    const all: Sized[] = Object.entries(records.fileTexts).map(([file, text]) => ({ file: rel(file), lines: text.split("\n").length }));
    const globs = workspaceGlobs(textOf(join(root, "package.json")), textOf(join(root, "pnpm-workspace.yaml")));
    const own = ownProjects(all.map((f) => f.file), withPackage.filter((folder) => !isListed(folder, globs)),
        (graph.imports ?? []).map((i) => ({ from: rel(i.file), to: rel(byId.get(i.target)?.file ?? i.file) })));
    const files = all.filter((f) => !own.some((folder) => isIn(f.file, folder)));

    const pieces = splitParts(files);
    const names = nameParts(pieces);
    const partOf = new Map<string, string>();
    const parts = pieces.map((p): Part => {
        for (const f of p.files) partOf.set(f.file, idOf(p));
        const inside = open(p.folder, p.files)
            .flatMap((q) => q.kind === "files" ? q.files.map((f) => ({ name: f.file, files: 1, lines: f.lines })) : [{ name: q.folder, files: q.files.length, lines: size(q.files) }])
            .sort((a, b) => b.lines - a.lines);
        return { id: idOf(p), name: names.get(p)!, files: p.files.length, lines: size(p.files), inside: inside.slice(0, 8).map(({ name, files }) => ({ name, files })) };
    });
    const part = (file: string) => partOf.get(rel(file));

    /* data between parts */
    const flows = new Map<string, Flow & { named: Map<string, number>; shared: Set<string> }>();
    for (const edge of graph.edges) {
        const source = byId.get(edge.source), target = byId.get(edge.target);
        if (!source || !target) continue;
        const from = part(source.file), to = part(target.file);
        if (!from || !to || from === to) continue;
        const what = whatMoves(source, target, edge);
        if (!what) continue;
        const key = `${from}\n${to}`;
        const flow = flows.get(key) ?? flows.set(key, { from, to, count: 0, results: 0, guessed: false, guesses: 0, names: [], examples: [], named: new Map(), shared: new Set() }).get(key)!;
        flow.count++;
        if (source.kind === "function" || source.kind === "class") flow.results++;
        if (edge.inferred) flow.guesses++;
        flow.named.set(what, (flow.named.get(what) ?? 0) + 1);
        if (what === UNNAMED || source.kind !== "function" && source.kind !== "class" && target.kind !== "param") flow.shared.add(what);
        const at = edge.occurrences[0];
        if (at) flow.examples.push({ file: rel(at.file), line: at.line, code: at.code, what, into: target.name, guessed: edge.inferred === true });
    }

    /* data in from, and out to, other code */
    const outside = new Map<string, Outside>();
    const note = (name: string, way: "in" | "out", file: string, line: number) => {
        const where = part(file);
        if (!where) return;
        const o = outside.get(name) ?? outside.set(name, { name, gives: {}, takes: {}, examples: [] }).get(name)!;
        const side = way === "in" ? o.gives : o.takes;
        side[where] = (side[where] ?? 0) + 1;
        if (o.examples.some((e) => e.way === way && e.line === line && e.file === rel(file))) return;
        if (o.examples.filter((e) => e.way === way && e.part === where).length < 3) {
            o.examples.push({ part: where, way, file: rel(file), line, code: records.fileTexts[file]?.split("\n")[line - 1]?.trim().slice(0, 200) ?? "" });
        }
    };
    const known = new Set([...builtinModules.map(packageOf), "bun", ...dependencies(root, [root, ...withPackage.map((f) => join(root, f))])]);
    const unfollowed = new Map<string, number>();
    /** Per file, the package behind each name it imports. */
    const packages = new Map<string, Map<string, string>>();
    for (const [file, results] of Object.entries(records.treeResults)) {
        if (!part(file)) continue;
        const here = new Map<string, string>();
        packages.set(file, here);
        for (const d of results.declarations) {
            if (d.kind !== "import" || d.typeOnly || !d.source || d.source.startsWith("/")) continue;
            const name = packageOf(d.source);
            if (!known.has(name) && !d.source.startsWith("node:") && !d.source.startsWith("bun:")) {
                unfollowed.set(name, (unfollowed.get(name) ?? 0) + 1);
                continue;
            }
            here.set(d.name, name);
            for (const use of d.uses) if (use.feeds?.length && use.how?.chain?.includes("await")) note(name, "in", file, use.line);
        }
        for (const [name, binding] of results.globals) {
            if (isRuntime(name)) for (const use of binding.uses) if (use.feeds?.length) {
                // `process.env.X` comes from the settings, `process.argv` from the command line.
                const step = use.how?.chain?.[0];
                note(name === "process" && step && /^\.\w+$/.test(step) ? name + step : name, "in", file, use.line);
            }
        }
    }
    for (const edge of graph.edges) {
        const end = byId.get(edge.target);
        if (end?.kind !== "call") continue;
        const callee = /^(?:new )?([\w$]+)/.exec(end.name)?.[1];
        if (!callee) continue;
        const name = packages.get(end.file)?.get(callee)
            ?? (isRuntime(callee) && !records.treeResults[end.file]?.topLevel.has(callee) ? callee : undefined);
        // `useEffect(() => …)`, `setTimeout(() => …)`: that hands over code to run, not data.
        const call = end.call === undefined ? "" : records.fileTexts[end.file]?.slice(end.call, end.call + 2000) ?? "";
        if (/^[^(]*\(\s*(async\s*)?(function\b|\([^()]*\)\s*(:[^=]+)?=>|[\w$]+\s*=>)/.test(call)) continue;
        if (name && !TIMERS.has(name)) note(name, "out", end.file, end.line);
    }

    const moving = (o: Outside) => [...Object.values(o.gives), ...Object.values(o.takes)].reduce((a, b) => a + b, 0);
    return {
        root,
        parts,
        partOf,
        // Proven flows decide the order: a pile of guesses is not a main road.
        flows: [...flows.values()].sort((a, b) => (b.count - b.guesses) - (a.count - a.guesses) || b.count - a.count).map(({ named, shared, ...flow }) => ({
            ...flow,
            guessed: flow.guesses === flow.count,
            names: [...named].map(([name, count]) => ({ name, count }))
                // What is handed over says more than a constant both sides read.
                .sort((a, b) => Number(shared.has(a.name)) - Number(shared.has(b.name)) || b.count - a.count || b.name.length - a.name.length)
                .slice(0, MAX_NAMES),
            examples: pickExamples(flow.examples, named),
        })),
        outside: [...outside.values()].sort((a, b) => moving(b) - moving(a)),
        files: files.length,
        lines: size(files),
        aside: [
            ...own.map((folder) => ({ name: folder, files: all.filter((f) => isIn(f.file, folder)).length, why: "its own package, used by nothing else here" })),
            ...(tests ? [{ name: "tests", files: tests, why: "test files" }] : []),
        ],
        unfollowed: [...unfollowed].map(([name, imports]) => ({ name, imports })).sort((a, b) => b.imports - a.imports),
        skipped: records.skipped.map(({ file, reason }) => ({ file: rel(file), reason })),
    };
}

const UNNAMED = "an unnamed function's result";

/** What an edge moves, by name; undefined when it is code, not data: a
 *  function or class handed over as it is. */
function whatMoves(source: GraphNode, target: GraphNode, edge: GraphEdge): string | undefined {
    if (source.kind === "type" || target.kind === "type") return undefined;
    if (source.kind === "function" || source.kind === "class") {
        if (!edge.occurrences.some((o) => o.resultOf !== undefined)) return undefined;
        if (source.name.startsWith("(")) return UNNAMED;
        return source.kind === "class" ? `new ${source.name}` : `${source.name}()`;
    }
    if (target.kind !== "param") return source.name;
    // `<Button title={x}>` and `send({ to: x })` fill in one property: say which.
    return edge.occurrences.find((o) => o.into && /^[A-Za-z_$]/.test(o.into))?.into ?? target.name;
}

/** One example per name before a second of any, proven ones first. */
function pickExamples(examples: Example[], named: Map<string, number>): Example[] {
    const seen = new Map<string, number>();
    return examples
        .map((e) => { const nth = seen.get(e.what) ?? 0; seen.set(e.what, nth + 1); return { e, nth }; })
        .sort((a, b) => Number(a.e.guessed) - Number(b.e.guessed) || a.nth - b.nth || named.get(b.e.what)! - named.get(a.e.what)!)
        .slice(0, MAX_EXAMPLES).map(({ e }) => e);
}
