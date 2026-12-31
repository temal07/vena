/**
 * Which files are the project's own source, and how to parse them.
 */

/**
 * Directories that are never the user's own source. Without this a plain
 * `flow .` walks node_modules and parses every dependency — in this repo
 * that's 496 of 505 matched files, and the resulting graph runs to gigabytes.
 */
const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "coverage", ".next", "vendor",
  "*.min.js",
]);

/**
 * Determines if a given path (relative to `projectDir`) is a project source file
 * worth analyzing, by filtering out ignored directories and ambient type declaration files.
 *
 * @param {string} relativePath - The path relative to the project directory.
 * @returns {boolean} True if the file should be analyzed as project source, false otherwise.
 */
export function isProjectSource(relativePath: string): boolean {
  if (relativePath.split("/").some((segment) => IGNORED_DIRS.has(segment))) return false;
  /**
   * Ambient type declarations: no runtime values, so no data flow to trace,
   * and they're the bulk of what ships inside packages.
   */
  if (relativePath.endsWith(".d.ts")) return false;
  /**
   * Minified bundles. IGNORED_DIRS catches the usual homes for vendored code,
   * but a checked-in bundle can live anywhere — `src/viewer/lib/cytoscape.min.js`
   * is under none of them, and on its own accounted for 8,621 of this repo's
   * 8,876 nodes. 97% of the graph was a dependency nobody wants to trace, and
   * it swamped every whole-project measurement.
   *
   * Filtering on the directory name wouldn't generalise — `lib/` is ordinary
   * source in plenty of projects. The property that actually matters is that
   * the file is minified: the names are mangled, so every edge is noise. The
   * `.min.` marker is the cheap version of that test; the general one is a
   * maximum line length, which needs the file's contents rather than its path.
   */
  if (/\.min\.[cm]?js$/.test(relativePath)) return false;
  return true;
}

/**
 * Whether to parse this file as JSX.
 *
 * The glob has always matched `.tsx` and `.jsx`, but the parser was never told
 * about them, so every JSX file in a project failed — `<div>` was read as a
 * less-than and the errors landed several tokens later ("Unterminated regular
 * expression literal"), pointing nowhere near the cause. On Hono that was 21
 * files, and every parse failure in the repo was one of them.
 *
 * `.ts` is the one extension that must stay false: there `<T>expr` is a type
 * assertion, and turning JSX on would reinterpret it as an unclosed element.
 * That ambiguity is exactly why TypeScript splits `.ts` from `.tsx` in the
 * first place. Everything else the glob matches can carry JSX — `.js` files
 * routinely do — and none of them have the type-assertion syntax to lose.
 */
export function allowsJsx(path: string): boolean {
    return !path.endsWith(".ts");
}

/** A test file: `*.test.ts`, `*.spec.ts`, or anything under a tests folder. */
export function isTestFile(file: string): boolean {
    return /(^|\/)(tests?|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}
