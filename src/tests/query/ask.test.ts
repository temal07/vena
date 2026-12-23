/**
 * `vena-trace "<question>"`: a question in plain words → the values or lines
 * it starts from, and the CLI that lists them and traces a clear first one.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rm } from 'fs/promises';
import { join, relative } from 'path';
import { analyse } from '../../scripts/analyse';
import { indexGraph, type Graph, type GraphIndex, type GraphNode } from '../../scripts/query';
import { ask, familyOf, isClear, isQuestion, joinedOf, parseQuestion, rankStarts, wordsOf, type Start } from '../../scripts/query/ask';
import { fixtureDir } from './helpers';

const FILES: Record<string, string> = {
    "server/middlewares/authentication.ts": [
        "export function parseAuthentication(ctx) {",                // 1
        "  const authorizationHeader = ctx.request.get(\"authorization\")", // 2
        "  const parts = authorizationHeader.split(\" \")",          // 3
        "  const token = parts[1]",                                 // 4
        "  return token",                                            // 5
        "}",                                                         // 6
        "export function check(token) {",                            // 7
        "  return lookup(token)",                                    // 8
        "}",                                                         // 9
        "function lookup(key) {",                                    // 10
        "  return key",                                              // 11
        "}",                                                         // 12
    ].join("\n"),
    "server/routes/editor.ts": [
        "export function editor(ctx) {",                             // 1
        "  const clientVersion = ctx.headers[\"x-editor-version\"]", // 2
        "  return save(clientVersion)",                              // 3
        "}",                                                         // 4
        "function save(version) {",                                  // 5
        "  return version",                                          // 6
        "}",                                                         // 7
    ].join("\n"),
    "src/other.ts": [
        "export function other(token) {",                            // 1
        "  const copy = token",                                      // 2
        "  return copy",                                             // 3
        "}",                                                         // 4
    ].join("\n"),
    "src/other.test.ts": [
        "import { other } from './other'",                           // 1
        "const authorizationHeader = other('x')",                    // 2
        "const again = authorizationHeader",                         // 3
    ].join("\n"),
    "src/compute.ts": [
        "export function compute(input) {",                          // 1
        "  const res = transform(input)",                            // 2
        "  return res",                                              // 3
        "}",                                                         // 4
        "function transform(v) {",                                   // 5
        "  return v",                                                // 6
        "}",                                                         // 7
    ].join("\n"),
    "src/dead.ts": [
        "export function dead(unusedThing) {",                       // 1
        "  return 1",                                                // 2
        "}",                                                         // 3
        "const given = 5",                                           // 4
        "dead(given)",                                               // 5
    ].join("\n"),
    "src/ShareTask.ts": [
        "import { loadThing } from './loader'",                      // 1
        "export class ShareTask {",                                  // 2
        "  perform(share, doc) {",                                   // 3
        "    return loadThing({",                                    // 4
        "      id: share.id,",                                       // 5
        "      docId: doc.id,",                                      // 6
        "    })",                                                    // 7
        "  }",                                                       // 8
        "}",                                                         // 9
    ].join("\n"),
    "src/loader.ts": [
        "export function loadThing({ id, docId }) {",                // 1
        "  return id + docId",                                       // 2
        "}",                                                         // 3
    ].join("\n"),
    "src/run.ts": [
        "export function run(fn, onError) {",                        // 1
        "  try {",                                                   // 2
        "    return fn()",                                           // 3
        "  } catch (err) {",                                         // 4
        "    return onError(err)",                                   // 5
        "  }",                                                       // 6
        "}",                                                         // 7
    ].join("\n"),
    "src/Client.ts": [
        "export class Client {",                                     // 1
        "  post(path, data) {",                                      // 2
        "    return send(path, data)",                               // 3
        "  }",                                                       // 4
        "}",                                                         // 5
        "function send(where, body) {",                              // 6
        "  return body",                                             // 7
        "}",                                                         // 8
    ].join("\n"),
    "src/Model.ts": [
        "export class Model {",                                      // 1
        "  save(params) {",                                          // 2
        "    return keep(params)",                                   // 3
        "  }",                                                       // 4
        "}",                                                         // 5
        "function keep(x) {",                                        // 6
        "  return x",                                                // 7
        "}",                                                         // 8
    ].join("\n"),
    "shared/version.ts": [
        "export const EDITOR_VERSION = \"1\"",                       // 1
        "export const copyVersion = EDITOR_VERSION",                 // 2
    ].join("\n"),
    // A word family: "validation" in a question, `validator` in the code.
    "src/validator.ts": [
        "export function validator(input) {",                        // 1
        "  const checked = input",                                   // 2
        "  return checked",                                          // 3
        "}",                                                         // 4
    ].join("\n"),
    // "The result of the `validationFunc` call" is `res`, not the function.
    "src/runCheck.ts": [
        "export function runCheck(target, validationFunc) {",        // 1
        "  register(validationFunc)",                                // 2
        "  const res = validationFunc(target)",                      // 3
        "  return keepIt(res)",                                      // 4
        "}",                                                         // 5
        "function keepIt(kept) {",                                   // 6
        "  return kept",                                             // 7
        "}",                                                         // 8
        "function register(fn) {",                                   // 9
        "  return fn",                                               // 10
        "}",                                                         // 11
        "export function loadAll() {",                               // 12
        "  return [1]",                                              // 13
        "}",                                                         // 14
        "export function useAll() {",                                // 15
        "  const items = loadAll()",                                 // 16
        "  return keepIt(items)",                                    // 17
        "}",                                                         // 18
    ].join("\n"),
    // "gitlab" in a question, `GitLab` in the code; Gitea's twin must lose.
    "plugins/sync/GitLabClient.ts": [
        "export function connectGitLab(clientSecret) {",             // 1
        "  const secret = clientSecret",                             // 2
        "  return secret",                                           // 3
        "}",                                                         // 4
    ].join("\n"),
    "plugins/sync/GiteaClient.ts": [
        "export function connectGitea(clientSecret) {",              // 1
        "  const secret = clientSecret",                             // 2
        "  return secret",                                           // 3
        "}",                                                         // 4
    ].join("\n"),
    // "static site generation" in a question, `ssg` in the code; the same value elsewhere must lose.
    "src/helper/ssg/ssg.ts": [
        "export function toSSG(dir) {",                              // 1
        "  const outputDir = dir",                                   // 2
        "  return save(outputDir)",                                  // 3
        "}",                                                         // 4
        "function save(path) {",                                     // 5
        "  return path",                                             // 6
        "}",                                                         // 7
    ].join("\n"),
    "src/build.ts": [
        "export function build(dir) {",                              // 1
        "  const outputDir = dir",                                   // 2
        "  return write(outputDir)",                                 // 3
        "}",                                                         // 4
        "function write(target) {",                                  // 5
        "  return target",                                           // 6
        "}",                                                         // 7
    ].join("\n"),
    // `parse` is another form of "parsed"; `use` (of `useParse`) is not short for "user".
    "src/parser.ts": [
        "export function parse(text) {",                             // 1
        "  const parts = text",                                      // 2
        "  return parts",                                            // 3
        "}",                                                         // 4
        "export function useParse(raw) {",                           // 5
        "  return parse(raw)",                                       // 6
        "}",                                                         // 7
    ].join("\n"),
    // `stat` is a word of its own, not short for "static".
    "src/files.ts": [
        "export function isDir(path) {",                             // 1
        "  const stat = path",                                       // 2
        "  return probe(stat)",                                      // 3
        "}",                                                         // 4
        "function probe(entry) {",                                   // 5
        "  return entry",                                            // 6
        "}",                                                         // 7
    ].join("\n"),
};

let dir = "";
let graph: Graph;
let index: GraphIndex;

beforeAll(async () => {
    dir = await fixtureDir(FILES);
    graph = (await analyse(dir)).graph as Graph;
    index = indexGraph(graph);
    await Bun.write(`${dir}/graph.json`, JSON.stringify(graph));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

const at = (start: Start | undefined) => (start ? `${relative(graph.root, start.file)}:${start.line}${start.node ? `:${start.node.name}` : ""}` : "none");
const first = (question: string, options = {}) => at(rankStarts(graph, index, question, options)[0]);

/* ------------------------------------------------------------- the words */

test("isQuestion: a space, or no file, makes a question; an address doesn't", () => {
    expect(isQuestion("where does the token go")).toBe(true);
    expect(isQuestion("authorizationHeader")).toBe(true);
    expect(isQuestion("src/a.ts:12")).toBe(false);
    expect(isQuestion("a.ts:res")).toBe(false);
    expect(isQuestion("global:process")).toBe(false);
});

test("wordsOf: camelCase, CONSTANT_CASE and kebab-case split into words, plurals made single", () => {
    expect(wordsOf("authorizationHeader")).toEqual(["authorization", "header"]);
    expect(wordsOf("OIDC_AUTH_URI")).toEqual(["oidc", "auth", "uri"]);
    expect(wordsOf("x-editor-version")).toEqual(["editor", "version"]);
    expect(wordsOf("headers")).toEqual(["header"]);
});

test("familyOf: a verb, its noun and its doer are one family; tenses and short stems are their own", () => {
    for (const word of ["validation", "validator", "validate"]) expect(familyOf(word)).toBe("validate");
    for (const word of ["authorization", "authorizer", "authorize"]) expect(familyOf(word)).toBe("authorize");
    for (const word of ["verification", "verifier", "verify"]) expect(familyOf(word)).toBe("verify");
    for (const word of ["updated", "updating", "station", "state"]) expect(familyOf(word)).toBe(word);
});

test("joinedOf: two words of one name written as one, never across a path", () => {
    expect(joinedOf("GitLabConnectDialog")).toContain("gitlab");
    expect(joinedOf("OAuthClient")).toContain("oauth");
    expect(joinedOf("src/GitLab")).not.toContain("srcgit");
});

test("parseQuestion: code, names, files and addresses; what follows 'until' is left out", () => {
    const q = parseQuestion("In `ApiClient.post` (app/utils/ApiClient.ts), follow `data` until it reaches `fetchJSON`.");
    expect(q.code).toEqual(["ApiClient.post", "data"]);
    expect([...q.names].sort()).toEqual(["data", "post"]);
    expect(q.paths).toEqual(["app/utils/ApiClient.ts"]);
    expect([...q.places]).toEqual(["ApiClient"]);
    expect(q.words.has("follow")).toBe(false);
    expect(q.words.has("fetch")).toBe(false);

    expect(parseQuestion("Where does `res` (src/compose.ts:38) end up?").addresses).toEqual([{ file: "src/compose.ts", line: 38 }]);
    expect(parseQuestion("where does REQUEST_TIMEOUT go").code).toEqual(["REQUEST_TIMEOUT"]);
});

test("parseQuestion: code names in single quotes count as code, as in backticks", () => {
    const q = parseQuestion("the 'data' argument of 'ApiClient.post' in the user's client");
    expect(q.code).toEqual(["data", "ApiClient.post"]);
    expect([...q.names].sort()).toEqual(["data", "post"]);
});

test("parseQuestion: going forward, where the value ends is left out; going back it stays", () => {
    expect(parseQuestion("the `text` field flows to applyMarkdownToDocument").code).toEqual(["text"]);
    expect(parseQuestion("the error goes to onError handler").words.has("handler")).toBe(false);
    expect(parseQuestion("Request passed to app.fetch").code).toContain("app.fetch");
    expect(parseQuestion("where do values that flow to sendMail come from", [], "backward").code).toContain("sendMail");
});

test("parseQuestion: a bare 'sent to X' says which value, 'is sent to X' where it goes; a dot in code ends no clause", () => {
    const named = parseQuestion("Where does the clientSecret sent to gitlab.connect go?");
    expect(named.words.has("gitlab")).toBe(true);
    expect(named.code).toContain("gitlab.connect");
    expect(parseQuestion("where does the token go after it is sent to the server").words.has("server")).toBe(false);
    const dotted = parseQuestion("the error goes to app.onError in compose");
    expect(dotted.code).toEqual([]);
    expect(dotted.words.has("compose")).toBe(true);
});

test("parseQuestion: initials of three or four words in a row are kept as candidates", () => {
    expect(parseQuestion("for static site generation, where does the output directory go").initials).toContain("ssg");
});

test("parseQuestion: 'the result of X' names X's call, not X", () => {
    expect([...parseQuestion("the result of the user's 'validationFunc' call in 'validator'").results]).toEqual(["validationFunc"]);
    expect(parseQuestion("the value returned by `load`").results.has("load")).toBe(true);
    expect(parseQuestion("what `post` returns").results.has("post")).toBe(true);
    expect(parseQuestion("the validation result goes to 'handler'").results.size).toBe(0);
    expect(parseQuestion("where does 'validationFunc' go").results.size).toBe(0);
});

test("parseQuestion: a hyphenated string in plain words is code, and may name a file", () => {
    expect(parseQuestion("x-editor-version request header read on server").code).toEqual(["x-editor-version"]);
    expect([...parseQuestion("Request passed to app.fetch in hono-base").places]).toContain("hono-base");
});

test("parseQuestion: framing words are kept aside, not matched", () => {
    const q = parseQuestion("Model.save params becomes request body");
    expect(q.words.has("param")).toBe(false);
    expect(q.soft.has("param")).toBe(true);
});

/* --------------------------------------------------------------- matching */

test("rankStarts: a value inside a function the question names beats the function", () => {
    expect(first("Client.post data argument becomes request body")).toBe("src/Client.ts:2:data");
});

test("rankStarts: a framing word is a name inside something the question names", () => {
    expect(first("Model.save params becomes request body")).toBe("src/Model.ts:2:params");
});

test("rankStarts: a string the question writes out beats words that merely match", () => {
    expect(first("x-editor-version request header read on server")).toBe("server/routes/editor.ts:2:clientVersion");
});

test("rankStarts: going forward, where the question says the value ends isn't its start", () => {
    expect(first("the input of compute flows to transform")).toBe("src/compute.ts:1:input");
});

test("rankStarts: plain words find a value by the words of its name", () => {
    expect(first("where does the authorization header go")).toBe("server/middlewares/authentication.ts:2:authorizationHeader");
});

test("rankStarts: a file the question names puts its values ahead of same-named ones elsewhere", () => {
    const starts = rankStarts(graph, index, "`token` in server/middlewares/authentication.ts");
    expect(at(starts[0]).startsWith("server/middlewares/authentication.ts:")).toBe(true);
    expect(starts.findIndex((s) => at(s) === "src/other.ts:1:token")).toBeGreaterThan(0);
});

test("rankStarts: a string the question writes finds the line that reads it", () => {
    expect(first("where does the `x-editor-version` header go")).toBe("server/routes/editor.ts:2:clientVersion");
});

test("rankStarts: a short word in code matches the word it shortens", () => {
    const res = rankStarts(graph, index, "where does the result go").find((s) => s.node?.name === "res");
    expect(res?.matched).toContain("res≈result");
});

test("rankStarts: test files are left out unless asked for", () => {
    const inTests = (starts: Start[]) => starts.some((s) => at(s).startsWith("src/other.test.ts"));
    expect(inTests(rankStarts(graph, index, "authorizationHeader"))).toBe(false);
    expect(inTests(rankStarts(graph, index, "authorizationHeader", { tests: true }))).toBe(true);
});

test("rankStarts: a value with nothing to trace in that direction is left out", () => {
    const named = (starts: Start[]) => starts.some((s) => s.node?.name === "unusedThing");
    expect(named(rankStarts(graph, index, "unusedThing", { direction: "forward" }))).toBe(false);
    expect(named(rankStarts(graph, index, "unusedThing", { direction: "backward" }))).toBe(true);
});

test("rankStarts: an address written into the question comes first", () => {
    const [start] = rankStarts(graph, index, "Where does `copy` (src/other.ts:2) end up?");
    expect(at(start)).toBe("src/other.ts:2:copy");
    expect(start!.matched).toContain("the address given");
});

test("rankStarts: a class named in the question names its file, and lines just after a rare call count as near it", () => {
    const starts = rankStarts(graph, index, "In ShareTask, loadThing is called with an `id` and a `docId`. Where do they come from?", { direction: "backward" });
    const args = starts.slice(0, 3).filter((s) => /^src\/ShareTask\.ts:[56]$/.test(at(s)));
    expect(args.length).toBeGreaterThan(0);
    expect(args[0]!.matched).toContain("the file named");
    expect(args[0]!.matched).toContain("near `loadThing`");
});

test("rankStarts: something thrown starts at the catch that receives it", () => {
    expect(first("when fn throws an error, where does the error go")).toBe("src/run.ts:4:err");
});

test("rankStarts: one word family meets across spellings: 'validation' finds what sits in `validator`", () => {
    expect(first("where does the input of the validation go")).toBe("src/validator.ts:1:input");
});

test("rankStarts: 'gitlab' meets `GitLab`, so GitLab's value beats Gitea's twin", () => {
    expect(first("where does the clientSecret for gitlab go")).toBe("plugins/sync/GitLabClient.ts:1:clientSecret");
});

test("rankStarts: initials the code uses as a word count: 'static site generation' finds `ssg`", () => {
    expect(first("for static site generation, where does the output directory go")).toBe("src/helper/ssg/ssg.ts:2:outputDir");
});

test("rankStarts: a word a few letters short of another isn't its abbreviation, unless it is another form of it", () => {
    const starts = rankStarts(graph, index, "for static site generation, where does the output directory go");
    expect(starts.some((s) => s.matched.some((m) => m.startsWith("stat≈")))).toBe(false);
    const parsed = rankStarts(graph, index, "where does the raw text of the user go after it is parsed");
    expect(parsed.some((s) => s.matched.includes("parse≈parsed"))).toBe(true);
    expect(parsed.some((s) => s.matched.includes("use≈user"))).toBe(false);
});

test("rankStarts: 'the result of the X call' starts at the value set from X(), not X", () => {
    expect(first("the result of the 'validationFunc' call in 'runCheck'")).toBe("src/runCheck.ts:3:res");
    expect(first("where does 'validationFunc' go")).toBe("src/runCheck.ts:1:validationFunc");
});

test("rankStarts: what a declared function returns starts at the function, whose trace reaches every caller", () => {
    expect(first("where does the array returned by 'loadAll' go")).toBe("src/runCheck.ts:12:loadAll");
});

/* ------------------------------------------------------------ ask and CLI */

test("ask: clear only when the first is far ahead of the second", () => {
    expect(ask(graph, index, "Where does `copy` (src/other.ts:2) end up?").clear).toBe(true);
    expect(ask(graph, index, "token").clear).toBe(false);
});

test("isClear: the function a value sits in is no rival for it", () => {
    const post = { id: "post", name: "post" } as GraphNode;
    const data = { id: "data", name: "data" } as GraphNode;
    const first: Start = { node: data, file: "/p/a.ts", line: 2, score: 10, matched: [], container: post };
    const container: Start = { node: post, file: "/p/a.ts", line: 1, score: 9, matched: [] };
    expect(isClear([first, container, { file: "/p/b.ts", line: 7, score: 4, matched: [] }])).toBe(true);
    expect(isClear([first, container, { file: "/p/b.ts", line: 7, score: 6, matched: [] }])).toBe(false);
});

const cli = join(import.meta.dir, "../../scripts/query/cli.ts");
const run = (...args: string[]) => {
    const result = Bun.spawnSync(["bun", cli, ...args, `${dir}/graph.json`, "--plain"], { cwd: dir });
    return { out: result.stdout.toString(), code: result.exitCode };
};

test("CLI: a question lists the best matches and traces a clear first one", () => {
    const { out, code } = run("Where does `copy` (src/other.ts:2) end up?");
    expect(code).toBe(0);
    expect(out).toContain("vena-trace: best matches for");
    expect(out).toContain("1. src/other.ts:2:copy [variable]");
    expect(out).toContain(`→ vena-trace src/other.ts:2:copy ${dir}/graph.json`);
    expect(out).toContain("vena-trace: tracing 1, the clear best match.");
    expect(out).toContain("copy [variable] (src/other.ts:2)");
});

test("CLI: each listed start comes with the exact command that traces it, flags included", () => {
    const { out } = run("token", "--back");
    const commands = out.split("\n").filter((line) => line.trim().startsWith("→ vena-trace "));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) expect(command).toMatch(/→ vena-trace \S+:\d+(:\S+)? \S+graph\.json --back$/);
});

test("CLI: a question without a clear best match lists, and traces nothing", () => {
    const { out, code } = run("token");
    expect(code).toBe(0);
    expect(out).toContain("vena-trace: no clear best match, so nothing is traced yet. Run the command under the one you mean");
    expect(out).not.toContain("names no file");
});

test("CLI: a question that matches nothing says so and fails", () => {
    const { out, code } = run("zzqx frobnicate");
    expect(code).toBe(1);
    expect(out).toContain("matches \"zzqx frobnicate\"");
});
