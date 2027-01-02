import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { askClaude, checkSteps, claudeArgs } from "../../scripts/overview/assistant";
import { buildOverview, type Overview } from "../../scripts/overview/build";
import { formatOverviewHtml } from "../../scripts/overview/html";
import { serveOverview } from "../../scripts/overview/serve";

/** Stands in for Claude Code: says what it was asked, as the real one's stream does. */
const FAKE = `
const question = await Bun.stdin.text(), resumed = process.argv[process.argv.indexOf("--resume") + 1];
const say = (x) => console.log(JSON.stringify(x));
if (question === "hang") { await Bun.write("pid.txt", String(process.pid)); await Bun.sleep(60000); }
if (question === "fail") { say({ type: "result", is_error: true, result: "Not logged in" }); process.exit(1); }
say({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/x/api/a.ts" } }] } });
say({ type: "result", session_id: "s1", structured_output: { answer: process.argv.includes("--resume") ? "again " + resumed : question, kind: "path",
  steps: [{ file: "api/a.ts", line: 2, what: "calls it" }, { file: "core/b.ts", line: 1, what: "adds" }, { file: "core/b.ts", line: 999, what: "no such line" }] } });
`;

let dir: string, overview: Overview, command: string[];
beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "vena-ask-")));
    const root = join(dir, "project");
    mkdirSync(join(root, "api"), { recursive: true });
    mkdirSync(join(root, "core"));
    writeFileSync(join(root, "api/a.ts"), `import { add } from "../core/b";\nexport const sum = add(1);\n`);
    writeFileSync(join(root, "core/b.ts"), `export function add(n: number) { return n + 1; }\n`);
    writeFileSync(join(dir, "secret.txt"), "not yours\n");
    writeFileSync(join(dir, "fake.js"), FAKE);
    command = [process.execPath, join(dir, "fake.js")];
    overview = await buildOverview(root);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("what Claude may do", () => {
    test("read, and ask Vena; nothing that edits, runs or goes online", () => {
        const args = claudeArgs(overview, {});
        expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
        for (const flag of ["--restricted", "--strict-mcp-config"]) expect(args).toContain(flag);
        expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    });
});

describe("what Claude says", () => {
    test("steps get their line and part from the project; made-up ones are dropped and counted", async () => {
        const progress: string[] = [];
        const answer = await askClaude(overview, "how?", { command, onProgress: (p) => progress.push(p) });
        expect(answer.steps.map((s) => [s.part, s.code])).toEqual([["api", "export const sum = add(1);"], ["core", "export function add(n: number) { return n + 1; }"]]);
        expect(answer.dropped).toBe(1);
        expect(progress).toEqual(["Reading a.ts"]);
    });

    test("nothing outside the project is read", () => {
        expect(checkSteps(overview, [{ file: "../secret.txt", line: 1, what: "x" }, { file: join(dir, "secret.txt"), line: 1, what: "x" }, null, "x"])).toEqual({ steps: [], dropped: 4 });
    });

    test("a failure says why", async () => {
        expect(askClaude(overview, "fail", { command })).rejects.toThrow("Not logged in");
        expect(askClaude(overview, "x", { command: [join(dir, "no-such-program")] })).rejects.toThrow("isn't installed");
    });
});

describe("the page's server", () => {
    const post = (url: string, body: object, init: RequestInit = {}) => fetch(`${url}ask`, { method: "POST", body: JSON.stringify(body), ...init });
    const last = async (r: Response) => JSON.parse((await r.text()).trim().split("\n").pop()!);

    test("answers, and goes on only with conversations it started", async () => {
        const { url, stop } = serveOverview(overview, { command });
        try {
            expect(await (await fetch(url)).text()).toContain('"ask":true');
            expect((await last(await post(url, { question: "how?", session: "someone-else" }))).answer.answer).toBe("how?");
            expect((await last(await post(url, { question: "and?", session: "s1" }))).answer.answer).toBe("again s1");
            expect((await post(url, { question: "  " })).status).toBe(400);
        } finally { stop(); }
    });

    test("turns away anyone without the address, or under another host name", async () => {
        const { url, stop } = serveOverview(overview, { command });
        try {
            const { origin, port } = new URL(url);
            expect((await fetch(origin)).status).toBe(404);
            expect((await post(`${origin}/`, { question: "how?" })).status).toBe(404);
            expect((await post(url, { question: "how?" }, { headers: { host: `evil.example:${port}` } })).status).toBe(404);
        } finally { stop(); }
    });

    test("stopping a question stops Claude", async () => {
        const { url, stop } = serveOverview(overview, { command });
        try {
            const abort = new AbortController();
            const asked = post(url, { question: "hang" }, { signal: abort.signal }).then((r) => r.text()).catch(() => {});
            const pidOf = () => { const file = join(overview.root, "pid.txt"); return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0; };
            for (let i = 0; i < 100 && pidOf() === 0; i++) await Bun.sleep(30);
            const pid = pidOf();
            expect(pid).toBeGreaterThan(0);
            abort.abort();
            await asked;
            let alive = true;
            for (let i = 0; i < 100 && alive; i++) { await Bun.sleep(30); try { process.kill(pid, 0); } catch { alive = false; } }
            expect(alive).toBe(false);
        } finally { stop(); }
    });

    test("the page's script is code a browser can read", () => {
        const html = formatOverviewHtml(overview, { ask: true });
        const script = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
        expect(() => new Function(script)).not.toThrow();
    });

    test("a page saved to a file has no question box", () => {
        expect(formatOverviewHtml(overview)).toContain('"ask":false');
    });
});
