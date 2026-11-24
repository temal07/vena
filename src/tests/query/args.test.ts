/**
 * vena-trace's command-line flags.
 */
import { expect, test } from 'bun:test';
import { DEFAULT_DEPTH, DEFAULT_MAX, parseArgs } from '../../scripts/query';

/* ------------------------------------------------------------- parseArgs */

test("parseArgs: bare target takes the default graph path and direction", () => {
    const args = parseArgs(["res"]);
    expect(args.positionals).toEqual(["res"]);
    expect(args.direction).toBe("forward");
    expect(args.maxDepth).toBe(DEFAULT_DEPTH);
    expect(args.maxNodes).toBe(DEFAULT_MAX);
});

test("parseArgs: a flag does not get eaten as the graph path", () => {
    // The bug this replaced: `--back` landed in argv[3] and became the filename.
    const args = parseArgs(["res", "--back"]);
    expect(args.positionals).toEqual(["res"]);
    expect(args.direction).toBe("backward");
});

test("parseArgs: flags may precede positionals and order is preserved", () => {
    const args = parseArgs(["--back", "--depth", "3", "res", "g.json"]);
    expect(args.positionals).toEqual(["res", "g.json"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(3);
});

test("parseArgs: every flag after the first is honoured", () => {
    // The old parse read argv[4] only, so trailing flags vanished silently.
    const args = parseArgs(["res", "g.json", "--back", "--depth", "3", "--max", "7"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(3);
    expect(args.maxNodes).toBe(7);
});

test("parseArgs: short forms match the long ones", () => {
    const args = parseArgs(["res", "-b", "-d", "2", "-m", "5"]);
    expect(args.direction).toBe("backward");
    expect(args.maxDepth).toBe(2);
    expect(args.maxNodes).toBe(5);
});

test("parseArgs: --strict is its own flag and does not imply --back", () => {
    // Both are boolean flags; sharing one branch would make either set both.
    const args = parseArgs(["res", "--strict"]);
    expect(args.strict).toBe(true);
    expect(args.direction).toBe("forward");
});

test("parseArgs: --back does not imply --strict", () => {
    const args = parseArgs(["res", "--back"]);
    expect(args.direction).toBe("backward");
    expect(args.strict).toBe(false);
});

test("parseArgs: --strict and --back compose", () => {
    const args = parseArgs(["res", "-s", "-b"]);
    expect(args.strict).toBe(true);
    expect(args.direction).toBe("backward");
});

test("parseArgs: a value flag with no value is an error, not a silent NaN", () => {
    expect(() => parseArgs(["res", "--depth"])).toThrow("--depth needs a number");
});

test("parseArgs: a value flag does not swallow the next flag", () => {
    expect(() => parseArgs(["res", "--depth", "--back"])).toThrow("positive integer");
});

test("parseArgs: non-numeric and zero values are rejected", () => {
    expect(() => parseArgs(["res", "--depth", "abc"])).toThrow("positive integer");
    expect(() => parseArgs(["res", "--max", "0"])).toThrow("positive integer");
});

test("parseArgs: unknown flags are rejected rather than ignored", () => {
    expect(() => parseArgs(["res", "--bogus"])).toThrow("unknown option --bogus");
});
