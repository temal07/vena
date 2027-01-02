/**
 * analyse(): the project-wide pipeline. A directory in, a Graph out: walk
 * every file, link imports across files, flatten declarations into nodes and
 * turn feeds into edges.
 */
import { argLanding, argTargets, attachUse, carryLanding, collectVariables, landed, withShape, relativeSpecifierResolver, SLOT_BASE, type SpecifierResolver } from "../engine";
import { parse } from "@typescript-eslint/typescript-estree";
import { Glob } from "bun";
import type { Binding, ForeignReceiver, Graph, GraphEdge, GraphNode, Guard, Occurrence, Results, Use } from "../types";
import { DATA_GLOBALS } from "../globals";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { allowsJsx, isProjectSource, isTestFile } from "./files";
import { aliasCandidates, readPathsConfig, type PathsConfig } from "./config";
import { readWorkspacePackages, workspaceCandidates, type WorkspaceMap } from "./workspaces";
import { resolveExportedName, resolveImport } from "./imports";
import { functionValues } from "./function-values";
import { collectGarbage } from "./memory";

export { allowsJsx, isProjectSource } from "./files";
export { aliasCandidates, parseJsonc } from "./config";
export { readWorkspacePackages, workspaceCandidates } from "./workspaces";
export { resolveImport } from "./imports";

type Feed = NonNullable<Use["feeds"]>[number];

/**
 * Longest snippet stored per edge occurrence. A minified file is a handful
 * of lines hundreds of kilobytes wide (cytoscape.min.js: 33 lines, longest
 * 229k chars); storing one verbatim per edge is what turned a 9-file graph
 * into 1.1GB of JSON. The viewer only renders a single line anyway.
 */
const MAX_SNIPPET = 200;

/** Freezes a file's records (VENA_FREEZE=1), so a write into them throws. */
function deepFreeze(value: unknown, seen = new Set<unknown>()): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (value instanceof Map) { for (const [k, v] of value) { deepFreeze(k, seen); deepFreeze(v, seen); } return; }
  if (value instanceof Set) { for (const v of value) deepFreeze(v, seen); return; }
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v, seen);
}

/** A return entry with arrays of its own, so linking can add to them. */
function copyReturn(r: NonNullable<Binding["returns"]>[number]): NonNullable<Binding["returns"]>[number] {
  return {
    ...r,
    ...(r.ways && { ways: [...r.ways] }),
    ...(r.at && { at: r.at.map((a) => ({ ...a })) }),
    ...(r.calls && { calls: [...r.calls] }),
  };
}

/**
 * A declaration's file+start is unique, so it doubles as a stable node id
 * for edges (feeds targets are stamped with the same file+start).
 * 
 * @param {string} file: the file it takes in
 * @param {number} start: start number (unique for each node)
 * @returns {string} a string combining the file and start position (number)
 */
function nodeId(file: string, start: number): string {
  return `${file}:${start}`;
}

/** What a build gives: the graph, and how complete it is. */
export type Analysis = {
  graph: Graph,
  filesAnalysed: number,
  /** Every identifier lookup across every file, bucketed. `unresolved` is the
   *  one to watch: `external` is names no project declares (see KNOWN_GLOBALS
   *  in engine.ts), so only this number moving means coverage changed. */
  lookups: { resolved: number, unresolved: number, external: number },
  /** Files matched by the glob that could not be parsed, with the parser's
   *  first line of complaint. Empty on a clean run. Each entry is a file
   *  missing from the graph, so a consumer that cares about completeness has
   *  to look here — nothing else signals the loss. */
  skipped: { file: string, reason: string }[],
  /** In-project import specifiers that reached no declaration — `imports.noFile`
   *  plus `imports.noDeclaration`. Package imports are not failures and are not
   *  counted. See `imports` for which kind of failure, which is the part that
   *  tells you whether the resolver or the export-chain walk is at fault. */
  unlinkedImports: number,
  /** Every import specifier bucketed by outcome. The cross-file linkage rate is
   *  `linked / (linked + noFile + noDeclaration)` — in-project specifiers only,
   *  since `external` is a dependency that was never meant to link and
   *  `typeOnly` / `namespace` could not have. That is the number that reads 80%
   *  on a repo of relative imports and collapsed to 44% on a monorepo. */
  imports: {
    total: number,
    typeOnly: number,
    namespace: number,
    external: number,
    noFile: number,
    noDeclaration: number,
    linked: number,
  },
};

/** A project's files, each read and walked on its own: what linking starts
 *  from. linkProject never changes them, so after a file changes only that
 *  file needs reading again before the project is linked again. */
export interface ProjectRecords {
  projectDir: string;
  treeResults: Record<string, Results>;
  fileTexts: Record<string, string>;
  skipped: { file: string, reason: string }[];
}

/**
 * Analyzes all source files in the given project directory, building a comprehensive
 * data flow graph of declarations, uses, and flow connections (feeds/returns/edges).
 *
 * @param {string} projectDir - The path to the root directory to be analyzed.
 * @returns {Promise<{
 *   graph: Graph,                                 // The constructed data flow graph.
 *   filesAnalysed: number,                        // Number of files successfully analyzed.
 *   lookups: {                                    // Stats on identifier lookups.
 *     resolved: number,                           // Identifiers resolved to a declaration.
 *     unresolved: number,                         // Identifiers not resolved.
 *     external: number                            // Identifiers resolved as external (globals).
 *   },
 *   skipped: { file: string, reason: string }[]   // Files that could not be parsed and why.
 * }>}
 */
export async function analyse(projectDir: string): Promise<Analysis> {
  return linkProject(await readProject(projectDir), collectGarbage);
}

/** Step 0: the project's source files and package.json files, as absolute paths. */
export async function listProject(projectDir: string): Promise<{ sourcePaths: string[], packageJsonPaths: string[] }> {
  // package.json rides along in the same scan: the workspace resolver needs
  // every one of them, and a second walk of the tree would cost more than
  // the whole scan does on a repo with node_modules installed.
  const glob = new Glob("**/{package.json,*.{ts,tsx,js,jsx,mjs,cjs}}");

  // Step 0: collect the file list before parsing any of it. Scanning and
  // parsing used to be one pass, which meant the set of project files wasn't
  // known until the last file had been walked — and an alias resolver has to
  // choose between the several targets a `paths` entry can list, which it can
  // only do by asking which of them exists. Splitting the pass costs one extra
  // traversal of an in-memory list and makes that question answerable.
  const sourcePaths: string[] = [];
  const packageJsonPaths: string[] = [];
  for await (const file of glob.scan(projectDir)) {
    // disregards non-project source files
    // specified in the isProjectSource function
    if (!isProjectSource(file)) continue;
    if (file === "package.json" || file.endsWith("/package.json")) packageJsonPaths.push(resolve(projectDir, file));
    else sourcePaths.push(resolve(projectDir, file));
  }
  return { sourcePaths, packageJsonPaths };
}

/**
 * What a specifier means in this project: which file, or which package. It
 * depends on the whole project, not only the importing file: which files
 * exist, and what tsconfig and every package.json say.
 *
 * Gap 22: teach the walker this project's own specifier vocabulary. Without
 * it every aliased import is read as a package and skipped, which on a repo
 * that uses them is not an edge case — it was a third of all in-project
 * imports on excalidraw, and each one hid a whole subtree.
 *
 * Workspace packages: a monorepo's packages import each other by the
 * name in their package.json, which reads as a dependency unless something
 * says otherwise — 42% of Documenso's imports were these, and every edge
 * between its packages was missing.
 */
export function specifierResolver(projectFiles: Set<string>, pathsConfig: PathsConfig, workspaces: WorkspaceMap): SpecifierResolver {
  const usesAliases = Object.keys(pathsConfig.paths).length > 0;
  const firstReal = (candidates: string[]) => candidates.find((candidate) => resolveImport(candidate, projectFiles));
  return usesAliases || workspaces.size
    ? (raw, importerFile) => {
        if (raw.startsWith(".")) return resolve(dirname(importerFile), raw);
        // tsconfig `paths` first: it is the project saying outright what a
        // specifier means, and a package name it maps is mapped on purpose.
        const aliased = usesAliases ? aliasCandidates(raw, pathsConfig) : [];
        // A matched pattern with several targets is a fallback list; the first
        // one that names a real file is the one meant.
        const viaAlias = firstReal(aliased);
        if (viaAlias) return viaAlias;
        // Then the workspace: only a candidate that is a real project file
        // counts. A sibling package whose entry is build output (`dist/`) has
        // no source here to link to, so it stays the package it was.
        const viaWorkspace = firstReal(workspaceCandidates(raw, workspaces));
        if (viaWorkspace) return viaWorkspace;
        // No pattern matched, so this really is a package — leave it as written
        // so it stays distinguishable from an in-project import that failed.
        // An alias that matched but found no file falls back to its first
        // target, which keeps the failure *visible*: it is an absolute path, so
        // the unlinked counter sees an in-project miss rather than mistaking it
        // for a dependency.
        return aliased[0] ?? raw;
      }
    : relativeSpecifierResolver;
}

/** Parses one file. Throws when it can't be parsed. */
export function parseSource(path: string, code: string) {
  return parse(code, { loc: true, range: true, jsx: allowsJsx(path) });
}

/** A skipped file's entry: the parser's first line of complaint. */
export function skippedFile(file: string, error: unknown): { file: string, reason: string } {
  return { file, reason: String((error as Error).message).split("\n")[0]! };
}

/** Steps 0 and 1: find the project's files, then read and walk each one.
 *  `keep` leaves files out, by absolute path, as if they weren't there. */
export async function readProject(projectDir: string, keep: (path: string) => boolean = () => true): Promise<ProjectRecords> {
  const listed = await listProject(projectDir);
  const sourcePaths = listed.sourcePaths.filter(keep), packageJsonPaths = listed.packageJsonPaths.filter(keep);
  const resolveSpecifier = specifierResolver(
    new Set(sourcePaths), await readPathsConfig(projectDir), await readWorkspacePackages(packageJsonPaths));

  // keep each file's source around so edge clicks can show the actual code
  // at the use site, not just a file:line reference.
  const fileTexts: Record<string, string> = {};

  // Step 1: parse + walk every file in the project.
  const treeResults: Record<string, Results> = {};
  const skipped: { file: string, reason: string }[] = [];

  for (const absolutePath of sourcePaths) {
    // reads the file's text content
    const code = await Bun.file(absolutePath).text();

    // Parse, and survive files that don't. A project you didn't write will
    // contain something this parser can't handle — a syntax level newer than
    // the installed version, a file the glob shouldn't have matched, a
    // half-finished edit. Letting that throw meant one bad file produced no
    // graph at all rather than a graph missing one file, which is the
    // difference between a degraded result and no result. Skips are collected
    // and returned rather than swallowed: an unanalysed file is a hole in the
    // graph, and a hole nobody is told about is worse than one they are.
    let tree;
    try {
      tree = parseSource(absolutePath, code);
    } catch (error) {
      skipped.push(skippedFile(absolutePath, error));
      continue;
    }

    // collects the variables in the AST
    // and stores the results in the treeResults object
    // format: {"some path": Results}
    treeResults[absolutePath] = collectVariables(tree, absolutePath, resolveSpecifier);
    // stores the file's text content
    fileTexts[absolutePath] = code;
  }

  return { projectDir, treeResults, fileTexts, skipped };
}

/** Steps 2 to 5: link the files' records into one graph. It reads `records`
 *  and never writes into them (see `own` below), so the same records can be
 *  linked again.
 *
 *  `collect` runs between stages. A one-off build passes collectGarbage, which
 *  keeps its peak memory down. A live graph doesn't: with every file's records
 *  in memory each collection is slow, and on Cal they doubled the time to link
 *  after an edit (1.5 s to 3.1 s). */
export function linkProject(records: ProjectRecords, collect: () => void = () => {}): Analysis {
  const { projectDir, treeResults, fileTexts, skipped } = records;
  if (process.env.VENA_FREEZE) deepFreeze(treeResults);
  collect();

  /** Lines per file, split once — `codeAt` is called for every occurrence of
   *  every edge, and re-splitting a large source each time is not free. */
  const fileLines: Record<string, string[]> = {};

  /** The source line (trimmed, truncated) at `file:line`, for edge-click display. */
  /** Step 3: the expression that changes a value, as one short line of source. */
  function changeText(file: string, [from, to]: [number, number]): string {
    const text = (fileTexts[file] ?? "").slice(from, to).replace(/\s+/g, " ").trim();
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }

  /** A use's conditions as text, innermost first; `not ` marks one that must be false. */
  function whenText(file: string, guards: Guard[]): string[] {
    return guards.map((g) => `${g.not ? "not " : ""}${changeText(file, g.range)}`);
  }

  function codeAt(file: string, line: number): string {
    const lines = (fileLines[file] ??= fileTexts[file]?.split("\n") ?? []);
    const text = lines[line - 1]?.trim() ?? "";
    return text.length > MAX_SNIPPET ? `${text.slice(0, MAX_SNIPPET)}…` : text;
  }


  // Linking never writes into a file's own results (treeResults). A live graph
  // links the same results again after every edit, and anything written into
  // them would be there twice the next time. What linking adds goes on the
  // graph node it makes for a declaration instead: a copy that owns its arrays
  // (uses, returns), made the first time linking adds something. Its id is set
  // in step 3, so the key order matches the node a declaration always made.
  const nodeOf = new Map<Binding, GraphNode>();
  const own = (b: Binding): GraphNode => {
    let node = nodeOf.get(b);
    if (!node) {
      node = { ...b, uses: [...b.uses], ...(b.returns && { returns: b.returns.map(copyReturn) }) } as GraphNode;
      nodeOf.set(b, node);
    }
    return node;
  };
  // Step 2: for each file, for each import declaration, find the real
  // declaration in the source file and move the uses onto it.
  const analysedFiles = new Set(Object.keys(treeResults));

  // Where every import specifier ended up. One number used to stand for this,
  // and it could only ever see one of the several ways an import fails: it
  // required `!resolvedSource`, so a specifier that found the right file and
  // then failed to find the name in it — every barrel — was counted as a
  // success. The instrument was wired to the wrong pipe, which is why the
  // project's cross-file coverage looked fine from the inside for so long.
  const imports = {
    /** Every import specifier in the project, of every kind. */
    total: 0,
    /** `import type` — no value crosses, so it can never carry an edge and is
     *  excluded from the denominator rather than counted as a failure. */
    typeOnly: 0,
    /** `import * as ns` — binds a module object, not a declaration. Excluded
     *  for the same reason: reaching `ns.foo` is member resolution, a different
     *  problem, and scoring it here would bury the two this pass is about. */
    namespace: 0,
    /** Specifier names no file in the project and doesn't look like it should:
     *  an ordinary dependency, correctly skipped. */
    external: 0,
    /** Points inside the project but no such file — a broken or unresolvable
     *  path. Includes an alias whose `paths` pattern matched but whose targets
     *  don't exist, which is why the resolver returns an absolute path even
     *  when it can't confirm one. */
    noFile: 0,
    /** The file was found and the name was not: gap 21's signature. Watch this
     *  one against `linked` — it is the barrel number. */
    noDeclaration: 0,
    /** Reached a real declaration. The numerator. */
    linked: 0,
  };

  /** Gap 16: placeholder node id → the parameters it turned out to mean —
   *  several for a whole object passed to a destructured one (gap 26), none
   *  for a property the callee doesn't read. */
  const deferredFeedResolutions = new Map<string, Binding[]>();
  /** The function whose parameters those are, and the call's argument
   *  position and property — how the argument arrives (argLanding). */
  const deferredLandings = new Map<string, { fn: Binding; argIndex: number; key?: string; fnOf?: Map<Binding, Binding>; several?: boolean }>();
  /** Gap 20: placeholder node id → where an assignment's value goes besides
   *  the field it writes — the enclosing targets, proven or not as they were. */
  const aroundFeeds = new Map<string, Feed[]>();
  /** Every import that linked, to the declaration it reached. */
  const linkedImports = new Map<Binding, Binding>();
  // Every deferred argument's gap 18 pass-through, used when the import never
  // yields a parameter — a package, an unlinked import, or no parameter at
  // that position. Filled up front, so each skip below falls back to it.
  const deferredFallbacks = new Map<string, Feed[]>();
  // Call ends (see endFor in calls.ts), and the deferred arguments whose
  // callee we can read after all: those don't end in the call, they are
  // simply not read by it.
  const callEnds = new Set<string>();
  const readInside = new Set<string>();
  for (const fileResults of Object.values(treeResults)) {
    for (const d of fileResults.deferredCallFeeds) {
      deferredFallbacks.set(nodeId(d.callee.file, d.id), d.fallback);
    }
    for (const decl of fileResults.declarations) if (decl.kind === "call") callEnds.add(nodeId(decl.file, decl.start));
  }

  for (const fileResults of Object.values(treeResults)) {
    for (const binding of fileResults.declarations) {
      // disregard non-import bindings
      if (binding.kind !== "import") continue;
      imports.total++;

      // Only specifiers that could have carried a value are scored.
      const scored = !binding.typeOnly && binding.imported !== "*";
      if (binding.typeOnly) imports.typeOnly++;
      else if (binding.imported === "*") imports.namespace++;

      // assign the source of the import
      const resolvedSource = resolveImport(binding.source!, analysedFiles);

      if (!resolvedSource) {
        // An absolute source is one the resolver recognised as in-project —
        // relative, or a matched alias — so failing it is this engine's bug.
        // Anything still bare is a package, and skipping it is correct.
        if (scored) isAbsolute(binding.source!) ? imports.noFile++ : imports.external++;
        continue;
      }

      // Ask the module for the name *it* knows this by, and let it forward the
      // question through as many re-exports as it takes.
      const forwardedTo = new Set<string>();
      const realDec = resolveExportedName(
        resolvedSource,
        binding.imported ?? binding.name,
        treeResults,
        analysedFiles,
        new Set(),
        forwardedTo,
      );

      if (!realDec) {
        // A project module that republishes a dependency's name (`export {
        // Button } from "react-email"`) has nothing of ours behind it. Counting
        // it as a miss made the unlinked number grow every time more imports
        // were resolved into the project — workspace packages are full of
        // these barrels — when no edge was missing at all.
        if (scored) forwardedTo.size ? imports.external++ : imports.noDeclaration++;
        continue;
      }
      if (scored) imports.linked++;
      linkedImports.set(binding, realDec);

      // Gap 16: this import is now linked, so any call site that deferred its
      // argument→parameter feed can be answered. Record the answer keyed by the
      // placeholder's file+start; the feed entries themselves are patched in one
      // pass below, because `use.feeds` holds copies rather than the placeholder.
      // Method calls (`C.m(x)`, gap 25 and 20) wait for step 2a below: the
      // class they reach can be one more import away.
      for (const d of fileResults.deferredCallFeeds) {
        if (d.callee !== binding || d.member !== undefined) continue;
        const realParams = argTargets(realDec, d.argIndex, d.key);
        if (!realParams) {
          if (realDec.kind === "function" || realDec.kind === "class") readInside.add(nodeId(binding.file, d.id));
          continue;
        }
        // Set the key value pair HERE ("file.ts:-1": the parameters it reaches)
        deferredFeedResolutions.set(nodeId(binding.file, d.id), realParams);
        deferredLandings.set(nodeId(binding.file, d.id), { fn: realDec, argIndex: d.argIndex, key: d.key });
      }

      const linked = own(realDec);
      for (const use of binding.uses) linked.uses.push(use);
    }
  }

  // Step 2a (gaps 20 and 25): calls and member accesses whose receiver's class
  // is in another file, now that every import that can link has. Each lookup
  // answers only when it is sure — one member of that name on that class — and
  // anything else stays unresolved: a missing edge, never a wrong one.
  /** The class `name` names in `file`: declared there, or imported into it. */
  const classByName = (file: string, name: string): Binding | undefined => {
    const found = treeResults[file]?.topLevel.get(name);
    if (found?.kind === "class") return found;
    const linked = found?.kind === "import" ? linkedImports.get(found) : undefined;
    return linked?.kind === "class" ? linked : undefined;
  };
  /** The class's own member, else the nearest superclass's — across files,
   *  since `extends` names a class declared or imported where it is written. */
  const memberOfClass = (cls: Binding, name: string, test: (d: Binding) => boolean, seen = new Set<Binding>()): Binding | undefined => {
    const own = (treeResults[cls.file]?.declarations ?? []).filter(
      (d) => d.name === name && (d.methodOf === cls.start || d.fieldOf === cls.start) && test(d));
    if (own.length > 0) return own.length === 1 ? own[0] : undefined;
    if (!cls.superName || seen.has(cls)) return undefined;
    seen.add(cls);
    const parent = classByName(cls.file, cls.superName);
    return parent ? memberOfClass(parent, name, test, seen) : undefined;
  };
  const fieldOfClass = (cls: Binding, name: string) => memberOfClass(cls, name, (d) => d.kind === "field");
  const getterOfClass = (cls: Binding, name: string) => memberOfClass(cls, name, (d) => d.methodOf !== undefined && d.typeName !== undefined);
  const methodOfClass = (cls: Binding, name: string) => memberOfClass(cls, name, (d) => d.kind === "function" && d.methodOf !== undefined);
  /** The class a foreign receiver holds an instance of, following `path`. */
  const classOfReceiver = (receiver: ForeignReceiver, path = receiver.path): Binding | undefined => {
    const real = linkedImports.get(receiver.imp);
    if (!real) return undefined;
    let cls: Binding | undefined;
    if (receiver.kind === "typeImport") cls = real.kind === "class" ? real : undefined;
    else if (receiver.kind === "aliasParam") {
      // A parameter of an imported function type: what that type says it is.
      const name = real.kind === "type" ? real.fnParamTypes?.[receiver.index ?? -1] : undefined;
      cls = name ? classByName(real.file, name) : undefined;
    } else cls = real.typeName ? classByName(real.file, real.typeName) : undefined;
    for (const step of path) {
      if (!cls) return undefined;
      const member = fieldOfClass(cls, step) ?? getterOfClass(cls, step);
      cls = member?.typeName ? classByName(cls.file, member.typeName) : undefined;
    }
    return cls;
  };
  /**
   * Who implements or extends what, across files: a class's `extends` and
   * `implements`, an interface's `extends`, each name resolved where it is
   * written (declared there, or imported).
   */
  const declByName = (file: string, name: string): Binding | undefined => {
    const found = treeResults[file]?.topLevel.get(name);
    return found?.kind === "import" ? linkedImports.get(found) : found;
  };
  const children = new Map<Binding, Binding[]>();
  for (const fileResults of Object.values(treeResults)) {
    for (const decl of fileResults.topLevel.values()) {
      if (decl.kind !== "class" && decl.kind !== "type") continue;
      const parents = [...(decl.superName ? [decl.superName] : []), ...(decl.typeParents ?? [])];
      for (const name of parents) {
        const parent = declByName(decl.file, name);
        if (parent && parent !== decl) (children.get(parent) ?? children.set(parent, []).get(parent)!).push(decl);
      }
    }
  }
  /** Every class that implements or extends `type`, however indirectly. */
  const implementersOf = (type: Binding): Binding[] => {
    const out: Binding[] = [];
    const seen = new Set<Binding>([type]);
    const queue = [...(children.get(type) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      if (next.kind === "class") out.push(next);
      queue.push(...(children.get(next) ?? []));
    }
    return out;
  };
  /**
   * The methods `name` a call on a value of these classes can reach: each
   * class's own (or inherited) method — or, for a class without one (an
   * abstract method), its subclasses'.
   */
  const methodsOf = (classes: Binding[], name: string): Binding[] => {
    const out = new Set<Binding>();
    for (const cls of classes) {
      const own = methodOfClass(cls, name);
      if (own) { out.add(own); continue; }
      for (const sub of implementersOf(cls)) {
        const m = methodOfClass(sub, name);
        if (m) out.add(m);
      }
    }
    return [...out];
  };
  /** The methods a deferred `o.m()` reaches. A receiver typed by an interface
   *  reaches every implementing class's; by a class, that class's. */
  const calledMethods = (imp: Binding, member: string, receiver?: ForeignReceiver, fallback?: Binding): Binding[] => {
    const real = imp.kind === "import" ? linkedImports.get(imp) : imp;
    let classes: Binding[];
    if (receiver?.kind === "typeImport" && receiver.path.length === 0 && real?.kind === "type") {
      classes = implementersOf(real);
    } else {
      const cls = calledClass(imp, receiver);
      classes = cls ? [cls] : [];
    }
    const methods = methodsOf(classes, member);
    return methods.length > 0 ? methods : fallback ? [fallback] : [];
  };
  /** The class whose method a deferred call reaches: through a foreign
   *  receiver, or an import named directly — a class (`C.m()`, static) or an
   *  instance (`env.m()`). */
  const calledClass = (imp: Binding, receiver?: ForeignReceiver): Binding | undefined => {
    if (receiver) return classOfReceiver(receiver);
    const real = linkedImports.get(imp);
    if (real?.kind === "class") return real;
    return real?.typeName ? classByName(real.file, real.typeName) : undefined;
  };

  for (const fileResults of Object.values(treeResults)) {
    for (const d of fileResults.deferredCallFeeds) {
      if (d.member === undefined) continue;
      const methods = calledMethods(d.callee, d.member, d.receiver, d.fallbackCallee);
      // Several candidates: each is a possible callee, only one runs — inferred.
      const fnOf = new Map<Binding, Binding>();
      const realParams: Binding[] = [];
      for (const method of methods) {
        for (const param of argTargets(method, d.argIndex, d.key) ?? []) {
          fnOf.set(param, method);
          realParams.push(param);
        }
      }
      if (methods.length === 0) continue;
      const key = nodeId(d.callee.file, d.id);
      if (realParams.length === 0 && methods.every((m) => argTargets(m, d.argIndex, d.key) === undefined)) {
        readInside.add(key);
        continue;
      }
      deferredFeedResolutions.set(key, realParams);
      deferredLandings.set(key, { fn: methods[0]!, argIndex: d.argIndex, key: d.key, fnOf, several: methods.length > 1 });
    }
    // The method name is a use of the method and carries the call's result on.
    // With no such method it is dropped, as the engine drops one it can't resolve.
    // With several, each carries it, inferred.
    for (const d of fileResults.deferredMethodUses) {
      const methods = calledMethods(d.receiver, d.member, d.receiverRef, d.fallbackCallee);
      for (const method of methods) {
        const use = methods.length === 1 ? d.use
          : { ...d.use, ...(d.use.feeds && { feeds: d.use.feeds.map((f) => ({ ...f, inferred: true })) }) };
        attachUse(own(method), { ...use }, d.inReturnStatement, d.fn && own(d.fn));
      }
    }
    // `o.x` read: the field, or the method when it isn't called.
    for (const d of fileResults.deferredMemberReads) {
      const cls = classOfReceiver(d.receiver);
      const member = cls && (fieldOfClass(cls, d.member) ?? methodOfClass(cls, d.member));
      if (member) attachUse(own(member), { ...d.use }, d.inReturnStatement, d.fn && own(d.fn));
    }
    // `o.x = v` writes field `x`; `o.f[k] = v` writes through field `f`.
    for (const d of fileResults.deferredMemberWrites) {
      const key = nodeId(d.file, d.id);
      const cls = d.member === undefined ? undefined : classOfReceiver(d.receiver);
      let field = cls && fieldOfClass(cls, d.member!);
      if (!field && d.receiver.path.length > 0) {
        const holder = classOfReceiver(d.receiver, d.receiver.path.slice(0, -1));
        field = holder && fieldOfClass(holder, d.receiver.path[d.receiver.path.length - 1]!);
      }
      if (field) deferredFeedResolutions.set(key, [field]);
      // No class behind `o`'s type (an imported object type): a plain object,
      // which now holds the value under `.k`.
      aroundFeeds.set(key, d.plain && !field && !cls ? [d.plain, ...d.around] : d.around);
    }
  }

  // Step 2b (gap 16): rewrite the deferred feed entries now that every import
  // that could be linked has been. One pass over every use rather than a scan
  // per deferral — there are far more uses than deferrals, and this way the
  // cost is paid once.
  //
  // A placeholder with no parameter passes through to its fallback, as gap 18
  // does for any call it can't resolve — `out = resolve(x)` with `resolve`
  // from "path" used to give no edge at all, while `out = atob(x)` gave
  // `~x -> out`. The fallback can hold another import's placeholder
  // (`known(pkg(x))`), hence the recursion; it only ever points outward, so it
  // can't cycle. Anything left unanswered keeps its negative start, which step
  // 4's `nodeIds.has(target)` guard drops.
  const expandDeferred = (fed: Feed): Feed[] => {
    // if fed.start < 0, this is the <blank> that we set in engine.ts
    if (fed.start >= 0) return [fed];
    const key = nodeId(fed.file, fed.start);
    const realParams = deferredFeedResolutions.get(key);
    // Gap 20: an assignment's value also goes where the expression around it does.
    const around = (aroundFeeds.get(key) ?? []).flatMap(expandDeferred);
    if (realParams) {
      const how = deferredLandings.get(key);
      return [
        ...realParams.map((p) => {
          // Where the argument sat (`[h, r]` at `.1`) is carried over once, below.
          const { into: _into, intoPath: _intoPath, from: _from, fromPath: _fromPath, ...rest } = fed;
          const onto: Feed = { ...rest, name: p.name, file: p.file, line: p.line, start: p.start };
          if (how?.several) onto.inferred = true;
          return how ? carryLanding(landed(onto, argLanding(how.fnOf?.get(p) ?? how.fn, how.argIndex, how.key, p)), fed) : onto;
        }),
        ...around.map((e) => carryLanding(withShape(e, fed.shape), fed)),
      ];
    }
    if (aroundFeeds.has(key)) return around.map((e) => carryLanding(withShape(e, fed.shape), fed));
    let fallback = deferredFallbacks.get(key);
    if (!fallback) return [fed];
    if (readInside.has(key)) fallback = fallback.filter((f) => !callEnds.has(nodeId(f.file, f.start)));
    // A slot (see function-values.ts) is no guess: the call is through a value.
    // Nor is a call end (endFor): the value really is passed to that call.
    return fallback.flatMap(expandDeferred).map((e) => ({
      ...carryLanding(withShape(e, fed.shape), fed),
      ...(fed.piece && { piece: true as const }),
      inferred: e.start >= SLOT_BASE ? e.inferred === true || fed.inferred === true : true,
    }));
  };

  collect();
  // Step 3: move the declarations into a flat "nodes" array:
  // every declaration from every file, uses already attached.
  const graph: Graph = { root: projectDir, nodes: [], edges: [] };

  for (const fileResults of Object.values(treeResults)) {
    for (const declaration of fileResults.declarations) {
      // skip every non-declaration (use) role
      if (declaration.role !== "declaration") continue;

      // skip every node that has imports
      if (declaration.kind === "import") continue;

      // A return's conditions, as text (see `Use.when`).
      for (const returned of own(declaration).returns ?? []) {
        for (const at of returned.at ?? []) {
          if (at.when) at.when = whenText(declaration.file, at.when as Guard[]);
        }
      }
      const node = own(declaration);
      node.id = nodeId(declaration.file, declaration.start);
      graph.nodes.push(node);
    }
  }

  // The data globals (`process`, `window`, …): every file's uses on one node
  // per name, so `process.env.X` read in two files is the same data. It has no
  // file of its own; `(global)` under the project root keeps paths printable.
  const globalNodes = new Map<string, GraphNode>();
  for (const fileResults of Object.values(treeResults)) {
    for (const [name, binding] of fileResults.globals) {
      let node = globalNodes.get(name);
      if (!node) {
        const file = join(projectDir, "(global)");
        const start = DATA_GLOBALS.indexOf(name);
        node = { ...binding, file, start, line: 0, uses: [], id: nodeId(file, start) };
        globalNodes.set(name, node);
        graph.nodes.push(node);
      }
      for (const use of binding.uses) node.uses.push(use);
    }
  }

  for (const node of graph.nodes) {
    node.uses.forEach((use, i) => {
      if (!use.feeds?.some((fed) => fed.start < 0)) return;
      // One entry per target, proven if any route to it was — the same rule
      // the engine applies to its own placeholders.
      const byTarget = new Map<string, Feed>();
      for (const fed of use.feeds.flatMap(expandDeferred)) {
        const key = nodeId(fed.file, fed.start);
        const seen = byTarget.get(key);
        if (!seen || (seen.inferred && !fed.inferred)) byTarget.set(key, fed);
      }
      node.uses[i] = { ...use, feeds: [...byTarget.values()] };
    });
  }

  collect();
  // Step 4: read the feeds stamped on each use: the use's owning declaration is
  // the thing being used, and use.feeds names the declaration that use flows into.
  // Draw an edge owning declaration -> fed declaration for each one, keeping
  // every use site that contributed to it so clicking the edge can show the code.
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  // A write into an imported object lands on the object where it is declared.
  const importedAs = new Map<string, string>();
  for (const [binding, real] of linkedImports) importedAs.set(nodeId(binding.file, binding.start), nodeId(real.file, real.start));
  const edgesByKey = new Map<string, GraphEdge>();
  // Gap 18: an edge is only "inferred" if *every* use behind it was. One proven
  // use is enough to make the edge real, so this ANDs rather than ORs — tracked
  // beside the edge because the answer isn't known until the last contributor.
  const allInferred = new Map<string, boolean>();
  for (const node of graph.nodes) {
    for (const use of node.uses) {
      if (!use.feeds) continue;
      // One use can feed several declarations — `const { a, b } = foo()`
      // reads foo once and flows into both — so this is a list, and each
      // entry becomes its own edge from the same use site.
      for (const fed of use.feeds) {
        const fedId = nodeId(fed.file, fed.start);
        const target = fed.shape === "contained" ? importedAs.get(fedId) ?? fedId : fedId;
        // the fed declaration may have been filtered out (e.g. an import);
        // only keep edges where both ends are real graph nodes.
        if (!nodeIds.has(target)) continue;
        // A field feeding itself — `clone.x = this.x` between two instances of
        // one class — says nothing a trace could use (gap 20).
        if (target === node.id && node.kind === "field") continue;

        const key = `${node.id}->${target}`;
        let edge = edgesByKey.get(key);
        if (!edge) {
          edge = { source: node.id, target, occurrences: [] };
          edgesByKey.set(key, edge);
        }
        // Which call this use enters as an argument, and which call's result it
        // carries out as the callee — one edge can do both, as in `f(g())`.
        const occurrence: Occurrence = { file: use.file, line: use.line, code: codeAt(use.file, use.line) };
        if (fed.call !== undefined) occurrence.argOf = fed.call;
        if (use.call !== undefined) occurrence.resultOf = use.call;
        if (fed.shape && fed.shape !== "same") occurrence.shape = fed.shape;
        if (fed.into !== undefined) occurrence.into = fed.into;
        if (fed.intoPath !== undefined) occurrence.intoPath = fed.intoPath;
        if (fed.from !== undefined) occurrence.from = fed.from;
        if (fed.fromPath !== undefined) occurrence.fromPath = fed.fromPath;
        if (fed.fallbackOf !== undefined) occurrence.fallbackOf = fed.fallbackOf;
        if (fed.piece) occurrence.piece = true;
        if (fed.change) occurrence.change = changeText(use.file, fed.change);
        if (use.when) occurrence.when = whenText(use.file, use.when);
        edge.occurrences.push(occurrence);
        allInferred.set(key, (allInferred.get(key) ?? true) && fed.inferred === true);
      }
    }
  }
  // The conditions are on the occurrences now; dropped from the uses so the
  // graph doesn't carry them twice.
  for (const node of graph.nodes) node.uses = node.uses.map((use) => {
    if (!use.when) return use;
    const { when: _when, ...rest } = use;
    return rest;
  });
  // Stamped only when true, so a proven edge keeps the shape it always had.
  for (const [key, edge] of edgesByKey) {
    if (allInferred.get(key)) edge.inferred = true;
    // What arrives, when every occurrence agrees and it isn't the value itself.
    const shapes = new Set(edge.occurrences.map((o) => o.shape ?? "same"));
    const [only] = shapes;
    if (shapes.size === 1 && only !== "same") edge.shape = only;
  }
  // A loop, not `push(...)`: a large repo has more edges than a call has room for arguments.
  for (const edge of edgesByKey.values()) graph.edges.push(edge);

  collect();
  // Step 5: calls made through a value, now that the whole graph exists.
  functionValues(graph, Object.values(treeResults).flatMap((r) => r.valueCalls), (holder) => linkedImports.get(holder), collect);
  pruneCallEnds(graph);
  // A function's params and slots hold its parameters' bindings, written out
  // again in full. Linking added to the parameter nodes, not the records, so
  // these show those nodes (less the id, as the records they held never had one).
  // One copy per parameter, shared by the params list and every slot.
  const views = new Map<Binding, Binding>();
  const linkedView = (b: Binding): Binding => {
    const linked = nodeOf.get(b);
    if (!linked) return b;
    let view = views.get(b);
    if (!view) {
      const { id: _id, ...rest } = linked;
      views.set(b, view = rest);
    }
    return view;
  };
  for (const node of graph.nodes) {
    if (node.params) node.params = node.params.map(linkedView);
    if (node.slots) node.slots = node.slots.map((slot) => ({
      ...slot,
      names: slot.names.map(linkedView),
      ...(slot.keys && { keys: Object.fromEntries(Object.entries(slot.keys).map(([k, bs]) => [k, bs.map(linkedView)])) }),
      ...(slot.restKey && { restKey: linkedView(slot.restKey) }),
    }));
  }

  // Imports, so an address can name data by the name a file imports it as.
  graph.imports = [];
  for (const [binding, real] of linkedImports) {
    if (binding.typeOnly) continue;
    const target = nodeId(real.file, real.start);
    if (nodeIds.has(target)) graph.imports.push({ file: binding.file, line: binding.line, name: binding.name, target });
  }

  // Roll every file's lookup tally into one. Without this the counts stay
  // buried in each file's Results and the only way to read them is to attach
  // a trace hook and scrape the phase line, which is no way to watch a number
  // you want to treat as a regression signal.
  const lookups = { resolved: 0, unresolved: 0, external: 0 };
  for (const fileResults of Object.values(treeResults)) {
    lookups.resolved += fileResults.lookups.resolved;
    lookups.unresolved += fileResults.lookups.unresolved;
    lookups.external += fileResults.lookups.external;
  }

  // Kept as the headline regression number it has always been, but now it can
  // actually see both failure modes: a specifier that found no file, and one
  // that found the file and not the name.
  const unlinkedImports = imports.noFile + imports.noDeclaration;

  return {graph, filesAnalysed: Object.keys(treeResults).length, lookups, skipped, unlinkedImports, imports};
}

/**
 * Call ends (see endFor in engine/calls.ts) are where data leaves the code we
 * can read, so only data counts: a function handed to a call (`useEffect(fn)`,
 * `router.post(path, handler)`) is a callback, not a value going out, and a
 * test's `expect(x).toBe(y)` is no destination. An end nothing reaches any
 * more — those, or the guesses of a call that found its function — goes too.
 */
function pruneCallEnds(graph: Graph): void {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const isEnd = (id: string) => byId.get(id)?.kind === "call";
  const dropped = new Set<string>();
  graph.edges = graph.edges.filter((edge) => {
    if (!isEnd(edge.target)) return true;
    const end = byId.get(edge.target)!;
    const source = byId.get(edge.source);
    const keep = source?.kind !== "function" && source?.kind !== "class" && !isTestFile(relative(graph.root, end.file));
    if (!keep) dropped.add(`${edge.source}>${edge.target}`);
    return keep;
  });
  const reached = new Set<string>();
  for (const edge of graph.edges) if (isEnd(edge.target)) reached.add(edge.target);
  graph.nodes = graph.nodes.filter((n) => n.kind !== "call" || reached.has(n.id));
  // A use that only fed a dropped end is a plain use again (see usesLine).
  if (dropped.size === 0) return;
  for (const node of graph.nodes) {
    node.uses = node.uses.map((use) => use.feeds
      ? { ...use, feeds: use.feeds.filter((fed) => !dropped.has(`${node.id}>${nodeId(fed.file, fed.start)}`)) }
      : use);
  }
}
