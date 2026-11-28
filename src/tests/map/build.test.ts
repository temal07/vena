/**
 * The broad map on small projects written here: no packages installed, as
 * when you've just downloaded someone's code.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { buildMap, type Box, type ProjectMap } from "../../scripts/map/build";
import { formatMapHtml } from "../../scripts/map/html";

function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "vena-map-test-"));
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }
    return root;
}
const box = (map: ProjectMap, name: string): Box => {
    const found = Object.values(map.boxes).find((b) => b.name === name);
    if (!found) throw new Error(`no box ${name}: ${Object.values(map.boxes).map((b) => b.name).join(", ")}`);
    return found;
};
const callsOf = (map: ProjectMap, name: string) =>
    box(map, name).steps.filter((s) => s.type === "call").map((s) => map.boxes[(s as { to: string }).to]!.name);
const exitsOf = (map: ProjectMap, name: string) =>
    box(map, name).steps.filter((s) => s.type === "exit" && !s.helper).map((s) => `${(s as { to: string }).to}:${(s as { call: string }).call}`);

const backend = {
    "server.js": [
        `import express from "express";`,
        `import { checkLogin } from "./auth.js";`,
        `import { loadUser } from "./users.js";`,
        `import { buildReply } from "./reply.js";`,
        `const app = express();`,
        `app.get("/users/:id", checkLogin, async (req, res) => {`,
        `  const user = await loadUser(req.params.id);`,
        `  res.json(buildReply(user));`,
        `});`,
        `app.listen(3000);`,
    ].join("\n"),
    "auth.js": `export function checkLogin(req, res, next) {\n  if (!req.cookies.session) return res.status(401).json({ error: "log in first" });\n  next();\n}\n`,
    "users.js": `import { db } from "./db.js";\n/** Get one user from the database. */\nexport async function loadUser(id) {\n  const row = await db.query("SELECT * FROM users WHERE id = $1", [id]);\n  if (!row) return null;\n  return { id: row.id, name: row.name };\n}\n`,
    "db.js": `import pg from "pg";\nexport const db = new pg.Pool();\n`,
    "reply.js": `export function buildReply(user) {\n  return user ? { name: user.name } : { error: "not found" };\n}\n`,
};

describe("a backend", () => {
    const map = buildMap(project(backend));

    test("the server file runs on its own", () => {
        expect(map.starts[0]).toMatchObject({ kind: "run", how: "runs server.js" });
    });
    test("a route handler is started by outside code, named by its route", () => {
        const route = map.starts.find((s) => s.how === `app.get("/users/:id")` && map.boxes[s.box]!.name.startsWith("on "));
        expect(route).toBeDefined();
        expect(callsOf(map, map.boxes[route!.box]!.name)).toEqual(["loadUser", "buildReply"]);
    });
    test("a named function handed to outside code starts too", () => {
        expect(map.starts.some((s) => map.boxes[s.box]!.name === "checkLogin" && s.how === `app.get("/users/:id")`)).toBe(true);
    });
    test("data leaves through packages that aren't even installed", () => {
        // Registering a route is how something starts, not data leaving.
        expect(exitsOf(map, "server.js")).toEqual(["express:express", "express:app.listen"]);
        // `db` is made in db.js by `new pg.Pool()`, so querying it goes to pg.
        expect(exitsOf(map, "loadUser")).toEqual(["pg:db.query"]);
    });
    test("doc comments become the description", () => {
        expect(box(map, "loadUser").doc).toBe("Get one user from the database.");
    });
});

describe("a backend set up the usual ways", () => {
    const map = buildMap(project({
        "src/main.ts": [
            `import express, { Request, Response } from "express";`,
            `import auth from "./auth";`,
            `import { getArticles } from "./articles";`,
            `const router = express.Router();`,
            `router.get("/articles", auth.optional, async (req: Request, res: Response) => {`,
            `  res.json(await getArticles(req.query));`,
            `});`,
            `express().use(router).listen(3000);`,
        ].join("\n"),
        "src/auth.ts": `import { expressjwt as jwt } from "express-jwt";\nexport default { optional: jwt({ credentialsRequired: false }) };\n`,
        "src/prisma.ts": `import { PrismaClient } from "@prisma/client";\ndeclare const global: { prisma?: PrismaClient };\nconst prisma = global.prisma || new PrismaClient();\nexport default prisma;\n`,
        "src/articles.ts": `import prisma from "./prisma";\nexport async function getArticles(query: any) {\n  const articles = await prisma.article.findMany({ where: query });\n  return articles.map((a: any) => a.title).join(", ");\n}\n`,
        "jest.config.ts": `import { readFileSync } from "fs";\nexport default JSON.parse(readFileSync("x", "utf8"));\n`,
        "e2e/setup.ts": `console.log("starting");\n`,
    }));
    const route = map.starts.find((s) => s.how === `router.get("/articles")`)!;
    test("middleware handed in ahead of the handler runs first", () => {
        expect(route.before).toEqual([{ name: "auth.optional", to: "express-jwt" }]);
    });
    test("a typed parameter belongs to its package; a client made behind || too", () => {
        expect(exitsOf(map, map.boxes[route.box]!.name)).toEqual(["express:res.json"]);
        expect(exitsOf(map, "getArticles")).toEqual(["@prisma/client:prisma.article.findMany"]);
    });
    test("config files and end-to-end tests aren't starts", () => {
        expect(map.starts.filter((s) => s.kind === "run").map((s) => s.how)).toEqual(["runs src/main.ts"]);
    });
});

describe("what counts as leaving", () => {
    const map = buildMap(project({
        "main.ts": [
            `import { readFileSync, writeFileSync } from "fs";`,
            `import { join } from "path";`,
            `function shout(s: string) { return s.toUpperCase().split("").join(""); }`,
            `const text = readFileSync(join("a", "b"), "utf8");`,
            `writeFileSync("out.txt", shout(text));`,
            `console.log([1, 2].map((n) => n * 2));`,
        ].join("\n"),
    }));
    test("files and printing leave; string and array helpers don't; path is only a helper", () => {
        expect(exitsOf(map, "main.ts")).toEqual(["fs:readFileSync", "fs:writeFileSync", "console:console.log"]);
        expect(exitsOf(map, "shout")).toEqual([]);
        expect(box(map, "main.ts").steps.some((s) => s.type === "exit" && s.helper && s.to === "path")).toBe(true);
    });
    test("callbacks run right away are part of their function, not boxes", () => {
        expect(Object.values(map.boxes).map((b) => b.name).sort()).toEqual(["main.ts", "shout"]);
    });
});

describe("a browser page", () => {
    const map = buildMap(project({
        "app.ts": [
            `function save(text: string) { localStorage.setItem("note", text); }`,
            `function onClick() { save((document.querySelector("textarea") as HTMLTextAreaElement).value); }`,
            `document.querySelector("button")!.addEventListener("click", onClick);`,
        ].join("\n"),
        "tsconfig.json": `{ "compilerOptions": { "lib": ["dom", "esnext"] } }`,
    }));
    test("a click handler is a start, and storage is where data leaves", () => {
        expect(map.starts.find((s) => s.kind === "handed")).toMatchObject({ how: `document.querySelector().addEventListener("click")` });
        expect(callsOf(map, "onClick")).toEqual(["save"]);
        expect(exitsOf(map, "save")).toEqual(["localStorage:localStorage.setItem"]);
    });
});

describe("a browser extension, without Chrome's types installed", () => {
    const map = buildMap(project({
        "src/background.ts": [
            `async function remember(tabId: number, url: string) {`,
            `  await chrome.storage.local.set({ [tabId]: url });`,
            `  await fetch("https://example.com/seen", { method: "POST", body: url });`,
            `}`,
            `chrome.tabs.onUpdated.addListener((tabId: number, info: { url?: string }) => {`,
            `  if (info.url) remember(tabId, info.url);`,
            `});`,
        ].join("\n"),
        "src/popup.ts": [
            `function show(items: string[]) {`,
            `  const list = document.querySelector("ul")!;`,
            `  for (const item of items) list.appendChild(Object.assign(document.createElement("li"), { textContent: item }));`,
            `}`,
            `document.getElementById("go")!.addEventListener("click", async () => {`,
            `  const { seen } = await chrome.storage.local.get("seen");`,
            `  show(seen);`,
            `});`,
        ].join("\n"),
        "tsconfig.json": `{ "compilerOptions": { "lib": ["dom", "esnext"] } }`,
    }));
    test("Chrome's events start things, named by the event", () => {
        const hows = map.starts.filter((s) => s.kind === "handed").map((s) => s.how).sort();
        expect(hows).toEqual([`chrome.tabs.onUpdated`, `document.getElementById().addEventListener("click")`]);
    });
    test("storage and the network are where data leaves; registering a listener isn't", () => {
        expect(exitsOf(map, "remember")).toEqual(["chrome:chrome.storage.local.set", "fetch:fetch"]);
        expect(exitsOf(map, "src/background.ts")).toEqual([]);
    });
    test("changing the page leaves to the page; looking at it doesn't", () => {
        expect(exitsOf(map, "show")).toEqual(["the page:list.appendChild", "the page:document.createElement"]);
    });
});

test("the page carries the map and the code", () => {
    const html = formatMapHtml(buildMap(project(backend)));
    expect(html).toContain("loadUser");
    expect(html).toContain("SELECT * FROM users");
    expect(html).not.toContain("/*__MAP__*/");
});
