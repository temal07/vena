/**
 * Workspace packages: in a monorepo, code imports a sibling package by the
 * `name` in its package.json — `@acme/email/templates/invite` — not by a
 * relative path. Read as written that is a bare specifier, so it was taken for
 * a dependency from npm and every edge between the repo's own packages went
 * missing. On Documenso and Cal that was over 40% of all imports.
 *
 * The rule is the package manager's own, not a list of names: every
 * package.json in the project (outside node_modules) declares a name and a
 * directory, and a specifier whose package part is that name means a file in
 * that directory.
 */
import { dirname, resolve } from "path";

/** The fields of a package.json that decide which file a specifier names. */
export type WorkspacePackage = {
  dir: string;
  exports?: unknown;
  main?: string;
  module?: string;
  types?: string;
};

/** Package name to its declarations; a list because a name can appear twice. */
export type WorkspaceMap = Map<string, WorkspacePackage[]>;

/**
 * Read every package.json the scan found into a name map.
 *
 * Takes the paths rather than scanning, because the caller already walks the
 * tree once for sources and a second walk is the expensive part on a repo with
 * node_modules installed. A name declared twice (a copied example, a fixture)
 * keeps both, shallowest first: a workspace member sits near the root, the
 * copies usually sit deeper, and the resolver takes the first one whose target
 * is a real project file, so the order only matters when both have one.
 */
export async function readWorkspacePackages(packageJsonPaths: string[]): Promise<WorkspaceMap> {
  const map: WorkspaceMap = new Map();
  const depth = (p: string) => p.split("/").length;
  for (const path of [...packageJsonPaths].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))) {
    let json: any;
    try { json = JSON.parse(await Bun.file(path).text()); }
    catch { continue; }                                   // malformed: not a package, not a crash
    if (!json || typeof json.name !== "string" || !json.name) continue;
    const pkg: WorkspacePackage = { dir: dirname(path), exports: json.exports };
    for (const field of ["main", "module", "types"] as const) {
      if (typeof json[field] === "string") pkg[field] = json[field];
    }
    const list = map.get(json.name);
    if (list) list.push(pkg); else map.set(json.name, [pkg]);
  }
  return map;
}

/**
 * Every absolute path a specifier could mean inside a workspace package, most
 * likely first. Empty when no package part matches, which means the specifier
 * really is a dependency.
 *
 * The package part is the whole name the map knows that the specifier starts
 * with, followed by nothing or by `/`: scoped names carry a slash of their own
 * (`@acme/email`), so splitting on the first or second slash would guess, while
 * matching against the declared names doesn't have to. Longest name wins, so
 * `@acme/ui-kit` is not read as `@acme/ui` plus `-kit`, and a nested package
 * declared under another's directory beats its parent.
 *
 * The caller tries the candidates against the analysed file set, so a target
 * that points at build output (`./dist/index.js`) simply fails to match and
 * the next one is tried.
 */
export function workspaceCandidates(raw: string, workspaces: WorkspaceMap): string[] {
  if (!workspaces.size || raw.startsWith(".") || raw.startsWith("/")) return [];
  let name: string | undefined;
  for (const candidate of workspaces.keys()) {
    if (raw !== candidate && !raw.startsWith(`${candidate}/`)) continue;
    if (!name || candidate.length > name.length) name = candidate;
  }
  if (!name) return [];
  const subpath = raw.slice(name.length + 1);           // "" for the bare package

  const out: string[] = [];
  for (const pkg of workspaces.get(name)!) {
    const at = (target: string) => resolve(pkg.dir, target);
    // 1. `exports`, the field that wins when it is there.
    for (const target of exportTargets(pkg.exports, subpath ? `./${subpath}` : ".")) out.push(at(target));
    // 2. Without a usable `exports` entry: a subpath is a path into the
    //    package directory, and the bare package is its entry fields, then its
    //    directory (whose index the import resolver already knows to find).
    //    Node refuses a subpath `exports` doesn't list, but a static reader
    //    has no reason to: a file at exactly that path is the one meant.
    if (subpath) out.push(at(subpath));
    else {
      for (const field of [pkg.main, pkg.module, pkg.types]) if (field) out.push(at(field));
      out.push(pkg.dir);
    }
  }
  return out;
}

/**
 * The targets an `exports` field gives for one subpath (`.` or `./x`).
 *
 * The field is a string (the `.` entry), an object of subpaths (keys start
 * with `.`), or an object of conditions for `.`. A subpath is an exact key or
 * a `*` pattern, longest prefix winning as Node does. A target can itself be
 * a conditions object or a fallback array; every string leaf is returned in
 * the order written, because which condition applies depends on who is
 * importing, and the one that names a source file is the one a static
 * reader can follow.
 */
function exportTargets(exportsField: unknown, subpath: string): string[] {
  if (exportsField === undefined || exportsField === null) return [];
  const isSubpathMap =
    typeof exportsField === "object" && !Array.isArray(exportsField) &&
    Object.keys(exportsField).some((key) => key.startsWith("."));
  if (!isSubpathMap) return subpath === "." ? leaves(exportsField, "") : [];

  const map = exportsField as Record<string, unknown>;
  if (subpath in map) return leaves(map[subpath], "");

  let best: { key: string; wildcard: string; prefix: number } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star), suffix = key.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (subpath.length < prefix.length + suffix.length) continue;
    if (best && prefix.length <= best.prefix) continue;
    best = { key, wildcard: subpath.slice(prefix.length, subpath.length - suffix.length), prefix: prefix.length };
  }
  return best ? leaves(map[best.key], best.wildcard) : [];
}

/** String targets inside a conditions object or fallback array, `*` filled in. */
function leaves(target: unknown, wildcard: string): string[] {
  if (typeof target === "string") return target.startsWith("./") ? [target.replaceAll("*", wildcard)] : [];
  if (Array.isArray(target)) return target.flatMap((t) => leaves(t, wildcard));
  if (target && typeof target === "object") return Object.values(target).flatMap((t) => leaves(t, wildcard));
  return [];                                              // null: an explicitly blocked subpath
}
