import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { buildOverview, isListed, isTest, MAX_PARTS, ownProjects, packageOf, splitParts, workspaceGlobs } from "../../scripts/overview/build";
import { formatOverviewHtml } from "../../scripts/overview/html";

const dirs: string[] = [];
function project(files: Record<string, string>): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "vena-flow-")));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
    }
    return dir;
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const sized = (sizes: Record<string, number>) => Object.entries(sizes).map(([file, lines]) => ({ file, lines }));
const ids = (sizes: Record<string, number>) => splitParts(sized(sizes)).map((p) => `${p.folder}:${p.kind}:${p.files.length}`);

describe("the main parts", () => {
    test("a wrapper folder is stepped through to the folders that matter", () => {
        expect(ids({ "src/api/a.ts": 50, "src/web/b.ts": 40, "src/db/c.ts": 30 })).toEqual(["src/api:folder:1", "src/web:folder:1", "src/db:folder:1"]);
    });

    test("small folders are put together, and no file is lost", () => {
        const sizes = { "src/api/a.ts": 500, "src/web/b.ts": 400, "src/x/c.ts": 5, "src/y/d.ts": 5, "src/z/e.ts": 5 };
        expect(splitParts(sized(sizes)).flatMap((p) => p.files)).toHaveLength(5);
        expect(ids(sizes)).toContain("src:small:3");
    });

    test("never more than fit on a screen, each file in exactly one", () => {
        const sizes: Record<string, number> = {};
        for (let a = 0; a < 12; a++) for (let b = 0; b < 12; b++) sizes[`packages/p${a}/d${b}/f.ts`] = 10 + a * b;
        const pieces = splitParts(sized(sizes));
        expect(pieces.length).toBeLessThanOrEqual(MAX_PARTS);
        expect(new Set(pieces.flatMap((p) => p.files.map((f) => f.file))).size).toBe(144);
        expect(pieces.flatMap((p) => p.files)).toHaveLength(144);
    });

    test("a project with no folders is one part", () => {
        expect(ids({ "a.ts": 10, "b.ts": 10 })).toHaveLength(1);
    });
});

describe("what belongs to the project", () => {
    test("a package nothing else uses is set aside, one that is used is not", () => {
        const files = ["src/a.ts", "bench/b.ts", "lib/c.ts"];
        expect(ownProjects(files, ["bench", "lib"], [{ from: "src/a.ts", to: "lib/c.ts" }])).toEqual(["bench"]);
    });

    test("never the whole project", () => {
        expect(ownProjects(["one/a.ts", "two/b.ts"], ["one", "two"], [])).toEqual([]);
    });

    test("the packages a root lists, in package.json or pnpm's file", () => {
        expect(workspaceGlobs('{"workspaces":["apps/*"]}', undefined)).toEqual(["apps/*"]);
        expect(workspaceGlobs('{"workspaces":{"packages":["./libs/*"]}}', undefined)).toEqual(["libs/*"]);
        expect(workspaceGlobs("{}", "packages:\n  - 'adapters/*'\n  - \"!adapters/old\" # gone\n\nallowBuilds:\n  esbuild: false\n")).toEqual(["adapters/*", "!adapters/old"]);
        expect(isListed("adapters/bun", ["adapters/*", "!adapters/old"])).toBe(true);
        expect(isListed("adapters/old", ["adapters/*", "!adapters/old"])).toBe(false);
        expect(isListed("benchmarks/jsx", ["adapters/*"])).toBe(false);
    });

    test("test files by the other names they go by", () => {
        for (const file of ["a.e2e.ts", "a.e2e-spec.ts", "a.integration-test.ts", "a.test.ts", "tests/a.ts"]) expect(isTest(file)).toBe(true);
        for (const file of ["latest.ts", "spec.ts", "contest.ts", "a.ts"]) expect(isTest(file)).toBe(false);
    });

    test("package names", () => {
        expect([packageOf("@prisma/client/edge"), packageOf("node:fs/promises"), packageOf("react-dom/server")]).toEqual(["@prisma/client", "fs", "react-dom"]);
    });
});

describe("the data that moves", () => {
    const shop = () => project({
        "package.json": '{"dependencies":{"mailer":"1","pg":"1"}}',
        "src/api/order.ts": `import { total } from "../core/price";\nimport { sendReceipt } from "../mail/send";\nimport { query } from "pg";\nimport { missing } from "@/nowhere";\nexport async function order(userId: string) {\n  const row = await query(userId);\n  const sum = total(row);\n  sendReceipt({ to: userId, sum });\n  missing(sum);\n}\n`,
        "src/core/price.ts": `export function total(row: { price: number }) {\n  const price = row.price;\n  return price;\n}\n`,
        "src/mail/send.ts": `import { deliver } from "mailer";\nimport { on } from "mailer";\nexport function sendReceipt(mail: { to: string; sum: number }) {\n  const from = process.env.MAIL_FROM;\n  deliver(mail, from);\n  on(() => mail.to, mail);\n}\n`,
        "src/api/order.test.ts": `import { order } from "./order";\norder("x");\n`,
    });

    test("arrows go the way the data goes, and say what moves", async () => {
        const o = await buildOverview(shop());
        expect(o.parts.map((p) => p.name).sort()).toEqual(["api", "core", "mail"]);
        const flow = (from: string, to: string) => o.flows.find((f) => f.from === `src/${from}` && f.to === `src/${to}`);
        expect(flow("api", "core")?.names.map((n) => n.name)).toEqual(["row"]);
        expect(flow("core", "api")?.names.map((n) => n.name)).toEqual(["total()"]);
        expect(flow("core", "api")?.results).toBe(1);
        expect(flow("api", "mail")?.names.map((n) => n.name).sort()).toEqual(["sum", "to"]);
        expect(flow("mail", "api")).toBeUndefined();
        expect(o.flows.every((f) => !f.guessed)).toBe(true);
    });

    test("outside code: waited for comes in, handed to goes out, code handed over doesn't count", async () => {
        const o = await buildOverview(shop());
        const named = Object.fromEntries(o.outside.map((x) => [x.name, x]));
        expect(named.pg?.gives).toEqual({ "src/api": 1 });
        expect(named["process.env"]?.gives).toEqual({ "src/mail": 1 });
        expect(Object.keys(named.mailer?.takes ?? {})).toEqual(["src/mail"]);
        expect(named.mailer?.examples.map((e) => e.code)).toEqual(["deliver(mail, from);"]);
    });

    test("what is missing is said: tests left out, imports not followed", async () => {
        const o = await buildOverview(shop());
        expect(o.aside).toEqual([{ name: "tests", files: 1, why: "test files" }]);
        expect(o.unfollowed).toEqual([{ name: "@/nowhere", imports: 1 }]);
    });

    test("what git ignores is left out, unless it is the folder asked for", async () => {
        const dir = project({ ".gitignore": "made/\n", "src/a.ts": "export const a = 1;\n", "made/b.ts": "export const b = 1;\n" });
        expect(Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode).toBe(0);
        expect((await buildOverview(dir)).files).toBe(1);
        expect((await buildOverview(join(dir, "made"))).files).toBe(1);
    });

    test("code can't break out of the page", async () => {
        const o = await buildOverview(project({ "a/x.ts": `export const s = "</script><script>alert(1)</script>";\n`, "b/y.ts": `import { s } from "../a/x";\nexport const t = s + "</script>";\n` }));
        const html = formatOverviewHtml(o);
        expect(html).not.toContain("<script>alert");
        expect(html.match(/<\/script>/g)).toHaveLength(1);
    });
});
