/**
 * Call ends: a value passed into a call we can't see into, whose result
 * nothing takes, ends at that call instead of vanishing from the trace. No
 * call is special-cased by name.
 */
import { expect, test } from 'bun:test';
import { reach } from './helpers';

const lines = (...l: string[]) => l.join("\n");

test("call ends: a value logged through a library logger ends at the log call", async () => {
    const src = lines(
        `import { Logger } from "@nestjs/common";`,                              // 1
        "export class S {",                                                    // 2
        "  private readonly logger = new Logger('S');",                        // 3
        "  run(url: string) {",                                                // 4
        "    this.logger.warn(`Sync failed for ${url}`);",                     // 5
        "  }",
        "}",
    );
    expect(await reach(src, "m.ts:4:url", "forward")).toContain("this.logger.warn()@5");
});

test("call ends: awaited, voided and .catch-chained calls are ends too", async () => {
    const src = lines(
        "declare const mailer: any; declare function track(x: string): void", // 1
        "export async function notify(email: string) {",                       // 2
        "  await mailer.send({ to: email });",                                 // 3
        "  void track(email);",                                                // 4
        "  mailer.queue(email).catch(() => {});",                              // 5
        "}",
    );
    const found = await reach(src, "m.ts:2:email", "forward");
    expect(found).toContain("mailer.send()@3");
    expect(found).toContain("track()@4");
    expect(found).toContain("mailer.queue()@5");
});

test("call ends: a call whose result is used is no end — the value goes on", async () => {
    const src = lines(
        "declare const mailer: any; declare function isDefined(x: unknown): boolean", // 1
        "export function check(email: string) {",                              // 2
        "  if (isDefined(email)) {}",                                          // 3
        "  const ok = mailer.verify(email);",                                  // 4
        "  return ok;",
        "}",
    );
    const found = await reach(src, "m.ts:2:email", "forward");
    expect(found.some((n) => n.endsWith("()@3"))).toBe(false);
    expect(found.some((n) => n.endsWith("()@4"))).toBe(false);
    expect(found).toContain("ok@4");
});

test("call ends: a function we can read is no end, even when it ignores the argument", async () => {
    const src = lines(
        "function one(a: string) { return a }",                                // 1
        "export function run(p: string, q: string) { one(p, q); }",            // 2
    );
    expect((await reach(src, "m.ts:2:q", "forward")).filter((n) => n.includes("()"))).toEqual([]);
});

test("call ends: a call through a value that finds its function is no end", async () => {
    const src = lines(
        "const h = { fn: (x: string) => { const out = x } }",                  // 1
        "export function run(secret: string) { h.fn(secret) }",                // 2
    );
    const found = await reach(src, "m.ts:2:secret", "forward");
    expect(found).toContain("out@1");
    expect(found.some((n) => n.startsWith("h.fn()"))).toBe(false);
});

test("call ends: a function handed to a call is a callback, not an end", async () => {
    const src = lines(
        "declare function useEffect(fn: () => void, deps: unknown[]): void",  // 1
        "function load() {}",                                                  // 2
        "export function View(id: string) { useEffect(load, [id]); }",         // 3
    );
    expect(await reach(src, "m.ts:2:load", "forward")).not.toContain("useEffect()@3");
    expect(await reach(src, "m.ts:3:id", "forward")).toContain("useEffect()@3");
});
