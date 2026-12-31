/**
 * Linking imports across files: which analysed file a specifier names, and
 * which declaration a name it imports really is, through any re-exports.
 */
import type { Binding, Results } from "../types";

/** Extensions the glob matches, in the order a resolver should prefer them */
const IMPORT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Which analysed file an import specifier names. 
 * @param base: the absolute path (extensionless (e.g. .ts, .js)) path the engine produced
 * @param files: A set of files that will be checked
 * @returns the matching key of `files` or undefined if the import points outside
 * the analysed set.
 */
export function resolveImport(base: string, files: Set<string>) : string | undefined {
    // 1. First case: If the base file exists (e.g. /project/util)
    // return it.
    if (files.has(base)) return base;
    
    // 2. Second case: If the base file with the extension exists (e.g. /project/util.ts)
    // return it.
    for (const extension of IMPORT_EXTENSIONS) {
      const candidate = base + extension;
      if (files.has(candidate)) return candidate;
    }

    // 3. Third case: Directory imports. The default file that's imported
    // whenever a directory instead of a file is imported is "index.ts" (Node convention).
    for (const extension of IMPORT_EXTENSIONS) {
      const candidate = base + "/index" + extension;
      if (files.has(candidate)) return candidate;
    }

    // 4. Fourth case: JS paths instead of TS paths. (Same for JSX --> TSX)
    if (base.endsWith(".js")) {
      const sibling = base.slice(0, -3) + ".ts";
      if (files.has(sibling)) return sibling;
    }

    if (base.endsWith(".jsx")) {
      const sibling = base.slice(0, -4) + ".tsx";
      if (files.has(sibling)) return sibling
    }

    return undefined;
}

/**
 * The declaration behind a name that some module publishes — following the
 * chain of re-exports for as long as one continues (gap 21).
 *
 * The old one-hop version asked "is there a declaration called `name` inside
 * this file?", which is the wrong question for a barrel. `export { makeThing }
 * from "./thing"` creates no local binding whatsoever — referencing the name
 * inside the barrel is a ReferenceError — so the answer was always no, and the
 * 2,459 specifiers on excalidraw that land on a barrel all linked to nothing.
 *
 * Four ways to answer, most precise first:
 *
 *   1. the file's own export table — a name it publishes and declares itself;
 *   2. a named re-export — forward the *source's* name, which is not always the
 *      one this module publishes it under (`export { default as Widget }`);
 *   3. a bare `export * from` — the star names nothing, so an unmatched name has
 *      to be *searched* for across every star source in turn;
 *   4. any declaration in the file with that name, exported or not.
 *
 * (4) is the behaviour that existed before this function did, kept as a last
 * resort rather than replaced. The export table is built from the syntax and
 * anything it misses would otherwise become a link that used to work and
 * silently stopped — so the precise answers get to go first, and the loose one
 * still catches whatever they don't. It only ever adds links, never removes.
 *
 * `seen` is not optional: `export *` cycles between two barrels are ordinary in
 * real projects, and without it the first one hangs the analysis.
 *
 * `packages`, when given, collects every package specifier the search was
 * forwarded into and could not follow. A barrel like
 * `export { Button } from "react-email"` publishes a name whose declaration is
 * a dependency's: no declaration is the right answer, and the caller needs
 * this to tell that apart from a name the project really failed to find.
 */
/** A method or an instance field: on a class, never in any module's scope. */
const isClassMember = (declaration: Binding) => declaration.methodOf !== undefined || declaration.fieldOf !== undefined;

export function resolveExportedName(
  file: string,
  name: string,
  treeResults: Record<string, Results>,
  analysedFiles: Set<string>,
  seen: Set<string>,
  packages?: Set<string>,
): Binding | undefined {
  // A namespace import binds the whole module object, not one declaration.
  // Reaching the members would mean resolving `ns.foo` at each use site, which
  // is a different problem entirely — so this returns nothing rather than
  // guessing at a declaration the import never named.
  if (name === "*") return undefined;

  const key = `${file}\u0000${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);

  const results = treeResults[file];
  if (!results) return undefined;

  // A method or field shares the declarations list but is never what a module
  // exports by name: `class P { parse() {} }` doesn't publish `parse`, and
  // `class F { make = () => {} }` doesn't publish `make` — Hono's `Factory`
  // has a `createMiddleware` field beside the exported function of that name.
  const declaredHere = (local: string) =>
    results.declarations.find((declaration) => declaration.name === local && !isClassMember(declaration));

  /** Continue into the module `source` names, asking it for `wanted`. */
  const follow = (source: string | undefined, wanted: string) => {
    if (!source) return undefined;
    const next = resolveImport(source, analysedFiles);
    // Still bare after the resolver had its turn: a dependency, not a miss.
    if (!next && !source.startsWith("/")) packages?.add(source);
    return next ? resolveExportedName(next, wanted, treeResults, analysedFiles, seen, packages) : undefined;
  };

  // 1. Published by this file under a name it declares itself.
  const local = results.exports.get(name);
  if (local) {
    const declaration = declaredHere(local);
    // `import { x } from "./a"; export { x }` — the other spelling of a barrel.
    // The local name is bound, but to an import, so the real declaration is one
    // module further on and under the name *that* module knows it by.
    if (declaration?.kind === "import") {
      const hit = follow(declaration.source, declaration.imported ?? declaration.name);
      if (hit) return hit;
    } else if (declaration) {
      return declaration;
    }
  }

  // 2. Forwarded by name from somewhere else.
  for (const reExport of results.reExports) {
    if (reExport.star || reExport.exported !== name) continue;
    const hit = follow(reExport.source, reExport.local!);
    if (hit) return hit;
  }

  // 3. Forwarded by a wildcard. `export * as ns from` is excluded on purpose:
  // it republishes the module as a single namespace rather than spilling its
  // names into this one, so searching through it for an arbitrary name would
  // invent a link the source never offered.
  for (const reExport of results.reExports) {
    if (!reExport.star || reExport.namespace) continue;
    const hit = follow(reExport.source, name);
    if (hit) return hit;
  }

  // 4. Pre-existing behaviour: any declaration of that name in the file.
  return results.declarations.find(
    (declaration) => declaration.name === name && declaration.kind !== "import" && !isClassMember(declaration)
  );
}
