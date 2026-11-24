/**
 * Path aliases from a project's tsconfig.json or jsconfig.json (`baseUrl`
 * and `paths`), so `@/lib/x` is read as a file in the project, not a package.
 */
import { dirname, resolve } from "path";

/**
 * JSON with the parts a tsconfig is allowed to have and `JSON.parse` is not:
 * `//` and block comments, and trailing commas. Every real tsconfig in the wild
 * has at least the comments — the one TypeScript itself scaffolds is mostly
 * comments — so a strict parse throws on the common case and the alias map
 * silently comes back empty.
 *
 * String-aware rather than a pair of regexes, because a specifier like
 * `"https://example.com"` contains a `//` that must survive, and a Windows path
 * contains escapes that must not end the string early.
 */
export function parseJsonc(text: string): any {
  let out = "";
  let inString = false, inLine = false, inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!, next = text[i + 1];
    if (inLine) { if (c === "\n") { inLine = false; out += c; } continue; }
    if (inBlock) { if (c === "*" && next === "/") { inBlock = false; i++; } continue; }
    if (inString) {
      out += c;
      if (c === "\\") { out += next ?? ""; i++; }        // escape: copy the pair verbatim
      else if (c === '"') inString = false;
      continue;
    }
    if (c === "/" && next === "/") { inLine = true; i++; continue; }
    if (c === "/" && next === "*") { inBlock = true; i++; continue; }
    if (c === '"') inString = true;
    out += c;
  }
  // Trailing commas, now that no comma inside a string can be mistaken for one.
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** The two fields of a tsconfig that decide what a bare specifier means. */
export type PathsConfig = { baseUrl?: string; paths: Record<string, string[]> };

/**
 * Read `baseUrl` and `paths` out of a project's tsconfig, following `extends`.
 *
 * Both are resolved to absolute paths here rather than at match time: `baseUrl`
 * is relative to the file that declares it, and a config three `extends` deep
 * declares it relative to *itself*, so the base has to be pinned as each file is
 * read or the meaning drifts with the inheritance chain.
 */
export async function readPathsConfig(dir: string): Promise<PathsConfig> {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const result = await readConfigFile(resolve(dir, name), new Set());
    if (result) return result;
  }
  return { paths: {} };
}

/**
 * One config file by its exact path, plus whatever it `extends`. Undefined when
 * the file doesn't exist, so the caller can fall through to the next candidate.
 *
 * Takes a file, not a directory, because `extends` names a file. Handing the
 * parent's *directory* back to the tsconfig.json/jsconfig.json search threw the
 * name away, so `"extends": "./tsconfig.base.json"` — the usual monorepo
 * spelling — was never read and its aliases were all scored as packages.
 */
async function readConfigFile(configPath: string, seen: Set<string>): Promise<PathsConfig | undefined> {
  if (seen.has(configPath)) return { paths: {} };         // extends cycle
  const file = Bun.file(configPath);
  if (!(await file.exists())) return undefined;
  seen.add(configPath);
  const dir = dirname(configPath);

  let config: any;
  try { config = parseJsonc(await file.text()); }
  catch { return { paths: {} }; }                          // malformed: no aliases, not a crash

  // Inherited first, so the child's own settings win on conflict.
  let result: PathsConfig = { paths: {} };
  const extendsField = config.extends;
  for (const parent of Array.isArray(extendsField) ? extendsField : extendsField ? [extendsField] : []) {
    if (typeof parent !== "string" || !parent.startsWith(".")) continue;   // package extends: not resolvable here
    // TypeScript accepts `"extends": "./base"` for `./base.json`.
    const parentPath = resolve(dir, parent);
    const inherited =
      (await readConfigFile(parentPath, seen)) ??
      (parentPath.endsWith(".json") ? undefined : await readConfigFile(`${parentPath}.json`, seen));
    if (!inherited) continue;
    result = { baseUrl: inherited.baseUrl ?? result.baseUrl, paths: { ...result.paths, ...inherited.paths } };
  }

  const options = config.compilerOptions ?? {};
  if (typeof options.baseUrl === "string") result.baseUrl = resolve(dir, options.baseUrl);
  if (options.paths && typeof options.paths === "object") {
    for (const [pattern, targets] of Object.entries(options.paths)) {
      if (Array.isArray(targets)) result.paths[pattern] = targets as string[];
    }
  }
  // `paths` without `baseUrl` has been legal since TS 4.1, and then targets
  // are relative to the config file itself.
  if (Object.keys(result.paths).length && !result.baseUrl) result.baseUrl = dir;
  return result;
}

/**
 * Every path a `paths` pattern says a specifier could mean, in the order the
 * config lists them. Empty when no pattern matches, which is the signal that
 * the specifier really is a package and should be left alone.
 *
 * A pattern holds at most one `*`, and TypeScript's rule is that the longest
 * matching prefix wins — `"@/core/*"` beats `"@/*"` for `"@/core/thing"` — so an
 * exact (starless) match is tried first and prefix matches are ranked by length.
 */
export function aliasCandidates(raw: string, config: PathsConfig): string[] {
  const base = config.baseUrl;
  if (!base) return [];

  const expand = (targets: string[], wildcard: string) =>
    targets.map((target) => resolve(base, target.replace("*", wildcard)));

  const exact = config.paths[raw];
  if (exact) return expand(exact, "");

  let best: { targets: string[]; wildcard: string; length: number } | undefined;
  for (const [pattern, targets] of Object.entries(config.paths)) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star), suffix = pattern.slice(star + 1);
    if (!raw.startsWith(prefix) || !raw.endsWith(suffix)) continue;
    if (raw.length < prefix.length + suffix.length) continue;
    if (best && prefix.length <= best.length) continue;
    best = { targets, wildcard: raw.slice(prefix.length, raw.length - suffix.length), length: prefix.length };
  }
  return best ? expand(best.targets, best.wildcard) : [];
}
