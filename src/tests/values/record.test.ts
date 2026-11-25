/**
 * --record: the collector that receives values from a running app, and the
 * Vite plugin that puts probes and the recorder into the traced files.
 */
import { expect, test } from 'bun:test';
import { startCollector } from '../../scripts/values/collector';
import { venaValues } from '../../scripts/values/vite';
import { recorderSource } from '../../scripts/values/recorder';

test("collector: counts add up across contexts, and samples stay distinct", async () => {
    const c = startCollector();
    try {
        const send = (body: object) => fetch(c.url, { method: "POST", body: JSON.stringify(body) });
        await send({ context: "tab1", counts: { s: 2 }, samples: [["s", 1, 1, '"a"'], ["s", 2, 2, '"b"']] });
        await send({ context: "tab1", counts: { s: 3 }, samples: [["s", 3, 3, '"a"']] });
        await send({ context: "popup", counts: { s: 1, t: 4 }, samples: [["t", 1, 4, "7"]] });
        expect(c.values()).toEqual({ s: { count: 4, samples: ['"a"', '"b"'] }, t: { count: 4, samples: ["7"] } });
        expect(c.events().map((e) => e.value)).toEqual(['"a"', '"b"', '"a"', "7"]);
        // A browser asks first; the answer has to allow a page reaching a local address.
        const pre = await fetch(c.url, { method: "OPTIONS" });
        expect(pre.headers.get("access-control-allow-private-network")).toBe("true");
        expect((await fetch(c.url, { method: "POST", body: "nope" })).status).toBe(400);
    } finally {
        c.stop();
    }
});

test("vite plugin: traced files get probes and the recorder, on the same first line", () => {
    const plan = new Map([["/p/src/a.ts", [{ id: "s", name: "x", kind: "decl" as const, line: 2 }]]]);
    const { plugin, report } = venaValues(plan, "http://127.0.0.1:1/");
    const p = plugin as { transform: (code: string, id: string) => { code: string } | null; resolveId: (id: string) => string | null; load: (id: string) => string | null };
    const out = p.transform(`import { y } from "./y";\nconst x = y + 1;\n`, "/p/src/a.ts?v=1")!;
    expect(out.code.split("\n")[0]).toBe(`import "virtual:vena-recorder"; import { y } from "./y";`);
    expect(out.code).toContain(`;globalThis[Symbol.for("vena.value")]("s", x);`);
    expect(out.code.split("\n").length).toBe(3);
    expect(report.placed.has("s")).toBe(true);
    expect(p.transform(`const z = 1;`, "/p/src/other.ts")).toBeNull();
    expect(p.load(p.resolveId("virtual:vena-recorder")!)).toContain("http://127.0.0.1:1/");
});

test("recorder: plain JavaScript a browser can run, recording and handing values back", () => {
    const sent: string[] = [];
    const source = recorderSource("http://127.0.0.1:1/");
    const key = Symbol.for("vena.value");
    const g = globalThis as Record<symbol, unknown>;
    const before = g[key];
    delete g[key];
    try {
        const fakeFetch = async (_url: string, init: { body: string }) => { sent.push(init.body); return new Response(); };
        new Function("fetch", "setTimeout", source)(fakeFetch, (f: () => void) => f());
        const record = g[key] as (id: string, v: unknown) => unknown;
        const obj = { a: 1 };
        expect(record("s", obj)).toBe(obj);
        expect(JSON.parse(sent[0]!)).toMatchObject({ counts: { s: 1 }, samples: [["s", 1, expect.any(Number), "{ a: 1 }"]] });
    } finally {
        g[key] = before;
    }
});
