/**
 * vena-mcp --live end to end: several agents, each with its own vena-mcp, in
 * one folder. They share one live process, and each answer includes every
 * edit saved before it was asked.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "fs";
import { rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { analyse } from "../../scripts/analyse";
import { fixtureDir } from "../query/helpers";

const MCP = join(import.meta.dir, "../../scripts/mcp/server.ts");
const LIVE = join(import.meta.dir, "../../scripts/live/server.ts");
const CLI = join(import.meta.dir, "../../scripts/query/cli.ts");

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

/** A folder, and a temp folder of its own so its live processes can be found and ended. */
async function project(files: Record<string, string>) {
    const dir = realpathSync(await fixtureDir(files));
    const temp = mkdtempSync(join(tmpdir(), "vl-"));
    const env = { ...process.env, TMPDIR: temp };
    const sockets = () => {
        const home = readdirSync(temp).find((name) => name.startsWith("vena-live-"));
        return home ? readdirSync(join(temp, home)).map((name) => join(temp, home, name)) : [];
    };
    const pids = () => sockets().filter((name) => name.endsWith(".lock")).map((name) => Number(readFileSync(name, "utf8")));
    cleanups.push(async () => {
        for (const pid of pids()) try { process.kill(pid); } catch {}
        for (let i = 0; i < 40 && sockets().some((name) => name.endsWith(".sock")); i++) await Bun.sleep(25);
        await rm(dir, { recursive: true, force: true });
        await rm(temp, { recursive: true, force: true });
    });

    /** One agent's own vena-mcp. */
    const agent = () => {
        const proc = Bun.spawn(["bun", MCP, "--live"], { cwd: dir, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
        cleanups.push(() => { proc.kill(); });
        const lines = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "", id = 0;
        return async (name: "vena_trace" | "vena_find", args: object) => {
            proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })}\n`);
            await proc.stdin.flush();
            while (!buffer.includes("\n")) {
                const { value, done } = await lines.read();
                if (done) throw new Error("vena-mcp ended");
                buffer += value;
            }
            const line = buffer.slice(0, buffer.indexOf("\n"));
            buffer = buffer.slice(line.length + 1);
            const { result } = JSON.parse(line);
            return { text: result.content[0].text as string, failed: result.isError as boolean };
        };
    };
    return { dir, env, agent, pids, write: (name: string, text: string) => Bun.write(join(dir, name), text) };
}

const files = {
    "util.ts": "export function clean(raw: string) {\n  return raw.trim()\n}\n",
    "main.ts": "import { clean } from \"./util\"\nconst email = clean(process.argv[2])\nconsole.log(email)\n",
};

test("two agents asking at once share one process, and each sees the other's edits at once", async () => {
    const p = await project(files);
    const one = p.agent(), two = p.agent();
    const [a, b] = await Promise.all([
        one("vena_trace", { address: "main.ts:email" }),
        two("vena_trace", { address: "main.ts:email" }),
    ]);
    for (const { text, failed } of [a, b]) {
        expect(failed).toBe(false);
        expect(text).toMatch(/^vena: live graph, with every edit saved up to \d\d:\d\d:\d\d\.\n\n/);
        expect(text).toContain("console.log() [call] (main.ts:3)");
    }
    expect(p.pids()).toHaveLength(1);

    // No waiting between the save and the question.
    await p.write("main.ts", files["main.ts"].replace("console.log(email)", "const sent = email\nfetch(sent)"));
    const after = await two("vena_trace", { address: "main.ts:email" });
    expect(after.text).toContain("sent [variable] (main.ts:3)");
    expect(after.text).not.toContain("console.log");
    await p.write("more.ts", "import { clean } from \"./util\"\nexport const extra = clean(\"x\")\n");
    expect((await one("vena_trace", { address: "util.ts:raw" })).text).toContain("more.ts:2");
    expect(p.pids()).toHaveLength(1);
}, 20_000);

test("answers what vena-trace does on a fresh graph, under the note", async () => {
    const p = await project(files);
    const ask = p.agent();
    await ask("vena_trace", { address: "main.ts:email" });
    await p.write("util.ts", `// a line above\n${files["util.ts"]}`);
    const graph = join(p.env.TMPDIR, "fresh.json");
    await Bun.write(graph, JSON.stringify((await analyse(p.dir)).graph));
    for (const [address, flags] of [["util.ts:raw", ["--back"]], ["util.ts:raw", []], ["main.ts:2", []]] as const) {
        const cli = Bun.spawnSync(["bun", CLI, address, graph, "--plain", ...flags]).stdout.toString();
        const live = await ask("vena_trace", { address, back: flags.length > 0 });
        expect(live.text.slice(live.text.indexOf("\n\n") + 2)).toBe(cli.replace(/^vena-trace: /gm, "vena: "));
    }
    // A question quotes lines as they are now, and names the tool to call next.
    const found = await ask("vena_find", { question: "the 'raw' parameter of 'clean'" });
    expect(found.text).toContain("→ vena_trace address: util.ts:2:raw");
    expect(found.text).toContain("export function clean(raw: string) {");
    expect(found.text).not.toContain("vena-trace");
}, 20_000);

test("says which file is stale, and that nothing matched", async () => {
    const p = await project(files);
    const ask = p.agent();
    await ask("vena_trace", { address: "main.ts:email" });
    await p.write("util.ts", "export function clean(raw: str");
    const stale = await ask("vena_trace", { address: "util.ts:raw" });
    expect(stale.failed).toBe(false);
    expect(stale.text).toContain("vena: stale, because they don't parse right now; their last good version is used: util.ts (");
    const none = await ask("vena_trace", { address: "main.ts:nope" });
    expect(none.failed).toBe(true);
    expect(none.text).toContain("in the live graph");
}, 20_000);

test("a new process takes over from one that died without cleaning up", async () => {
    const p = await project(files);
    const ask = p.agent();
    await ask("vena_trace", { address: "main.ts:email" });
    const [first] = p.pids();
    process.kill(first!, "SIGKILL");
    await Bun.sleep(50);
    expect((await ask("vena_trace", { address: "main.ts:email" })).text).toContain("console.log()");
    expect(p.pids()).toHaveLength(1);
    expect(p.pids()[0]).not.toBe(first!);
}, 20_000);

test("a second process for the same folder ends by itself, and a stopped one leaves nothing behind", async () => {
    const p = await project(files);
    await p.agent()("vena_trace", { address: "main.ts:email" });
    const second = Bun.spawn(["bun", LIVE, p.dir], { env: p.env });
    expect(await second.exited).toBe(0);
    const [pid] = p.pids();
    process.kill(pid!);
    for (let i = 0; i < 40 && p.pids().length > 0; i++) await Bun.sleep(25);
    expect(p.pids()).toEqual([]);
    expect(existsSync(p.dir)).toBe(true);
}, 20_000);
