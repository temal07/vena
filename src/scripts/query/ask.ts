/**
 * A question in plain words → the values, or lines, it most likely starts
 * from, so an agent can call Vena before it has read any code:
 *
 *   vena-trace "where does the bearer token from the Authorization header go" graph.json
 *
 * Word matching over what graph.json already holds, with no model: each
 * value's name split into words (`authorizationHeader` → authorization,
 * header), the function or class it sits in, its file's path, and the code of
 * every line a flow passes through, which is how strings (`x-editor-version`)
 * and field paths (`ctx.input.body`) are found. Rare words count for more than
 * common ones — `user` names 2,557 values on Outline, `oidc` a handful — so a
 * question's specific words decide, not its everyday ones. Two more signals:
 * a class the question names names its file (`ApiClient.post` → ApiClient.ts),
 * and code just after a rare piece the question writes counts as near it (the
 * arguments after `loadPublicShare(`, the handler after "documents.update").
 *
 * Words meet across spellings: one word family, at a discount ("validation"
 * for `validator`), two words of a name written as one ("gitlab" for
 * `GitLab`), and initials the code uses as a word ("static site generation"
 * for `ssg`). A short word stands for a longer one when it leaves out three
 * letters or more, or a word ending (`res` for "result", `parse` for
 * "parsed"), not otherwise (`stat` isn't "static"). And "the result of the
 * `validationFunc` call" starts at the value set from that call.
 *
 * Decided on 2026-12-22: the same command as an address; a single word is a
 * one-word question; the first match is traced only when it is clearly ahead
 * of the second (twice its score).
 *
 * Checked offline with bench/find-starts.ts: the right start was in the top 5
 * for 12 of the 15 deep and hard bench questions, and first for 10 — with
 * these rules written with those questions in view, so new questions are the
 * real test. On 32 a fresh model wrote later, held out from every rule here,
 * it was in the top 5 for 16 of 17 that name the value, but only 3 of 15 that
 * describe it in other words ("the digest function" for `generator`): words
 * that never appear in the code can't be matched.
 */
import { readFileSync } from "fs";
import { basename, relative } from "path";
import { where } from "./address";
import type { Direction, Graph, GraphIndex, GraphNode } from "./graph";
import { isTestFile } from "./view";

/** Where a question could start: a value declared there, or a line a flow passes through. */
export type Start = {
    /** The value; absent when the match is a line that declares none that matched. */
    node?: GraphNode;
    /** Absolute, as on nodes. */
    file: string;
    line: number;
    score: number;
    /** What matched — the question's words, its code in quotes — so a reader can judge. */
    matched: string[];
    /** For a value: the function or class it sits in. */
    container?: GraphNode;
};

export type AskOptions = {
    direction?: Direction;
    /** Match values and lines in test files too. */
    tests?: boolean;
};

export type Asked = {
    /** Best first, at most `ASK_LIMIT`. */
    starts: Start[];
    /** How many matched in all. */
    total: number;
    /** The first is far enough ahead of the second to trace without asking. */
    clear: boolean;
};

/** Starts a question lists. */
export const ASK_LIMIT = 5;

/** The first match is traced when it scores at least this many times the second. */
export const CLEAR_RATIO = 2;

/**
 * How much each kind of match counts. A word counts its rarity, about 3 for
 * an everyday word on Outline and 11 for one seen once; these scale it.
 */
const WEIGHT = {
    /** A word of the function or class a value sits in, not of its own name. */
    context: 0.5,
    /** A word of the value's file path. */
    fileWord: 0.5,
    /** A short code word that starts a question word: `res` for "result". */
    abbreviation: 0.6,
    /** A word of the same family as a question word: `validator` for "validation". */
    family: 0.6,
    /** A word of a line's code: lines have more words than names, so each counts less. */
    line: 0.6,
    /** Right after a rare piece of code the question writes: this share of what having it on the
     *  line counts, falling to nothing `NEAR_LINES` on. Never as much as the line itself. */
    near: 0.75,
    /** A string the question writes out (`x-editor-version`, `ctx.input.body`), found as is on a line:
     *  counted this many times over, since words that merely match can't be that specific. */
    verbatim: 2,
};

/**
 * What counts on its own, in units of the most one word of a name can count
 * (a word seen once: 11 on Outline, 3 in a ten-line project), so a bonus
 * weighs the same against words in a small project as in a large one.
 */
const BONUS = {
    /** In a file the question names, or under a folder it names. */
    namedFile: 0.75,
    namedFolder: 0.3,
    /** At an address written into the question. */
    address: 10,
    /** A `catch` parameter, when the question is about something thrown. */
    caught: 0.4,
};

/**
 * A short word in code stands for a longer one when it leaves out at least
 * this many letters: `res` for "result", `auth` for "authorization". A word a
 * letter or two short of another is usually a word of its own: `stat` isn't
 * "static", `use` isn't "user". Unless what's left makes another form of the
 * same word (`parse` for "parsed", `load` for "loader"); and `SHORT_FORMS` are
 * so common in code that they count though they leave out fewer.
 */
const ABBREVIATION_DROPS = 3;
const SHORT_FORMS = new Set(["err", "val", "conf"]);
const INFLECTED = /^(?:s|es|ed|er)$/;

/** `word` in code stands for `long` in the question: see `ABBREVIATION_DROPS`. */
function shortens(word: string, long: string): boolean {
    if (long.length <= word.length || !long.startsWith(word)) return false;
    const rest = long.slice(word.length);
    return rest.length >= ABBREVIATION_DROPS || SHORT_FORMS.has(word) || INFLECTED.test(rest) || (rest === "d" && word.endsWith("e"));
}

/** How far after a rare piece of code the question writes a line still counts as near it. */
const NEAR_LINES = 30;
/** Code the question writes counts as a place when at most 1 flow line in this many carries it, or `NEAR_FEW` lines. */
const NEAR_SHARE = 400;
const NEAR_FEW = 3;
/** Places are looked for in the files of this many best matches, and in files the question names. */
const NEAR_FILES_FROM = 200;

/** A target that isn't an address: it has a space, or no `:` to give a file by. */
export function isQuestion(target: string): boolean {
    return /\s/.test(target.trim()) || !target.includes(":");
}

/* ------------------------------------------------------------------ words */

/** One spelling per word, so `headers` meets `header` and `entries` meets `entry`. */
function stem(word: string): string {
    if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
    if (word.length > 3 && word.endsWith("s") && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
    return word;
}

/**
 * A verb, its noun and its doer: "validation", `validator` and `validate` are
 * one family, as are "authorization" and `authorize`. The longer endings come
 * first: "verification" is a -fy word, not an -ate one. Tenses aren't
 * joined, as for every other verb. Kin match at a discount and keep their own
 * rarity, so a rare "authorization" isn't drowned by an everywhere `authorize`.
 */
const FAMILIES: [RegExp, string][] = [
    [/^(\w{2,})(?:ification|ifier)$/, "$1ify"],
    [/^(\w{2,})(?:ization|izer)$/, "$1ize"],
    [/^(\w{3,})(?:ation|ator)$/, "$1ate"],
];

/** A word's family: "validation" and `validator` → validate. */
export function familyOf(word: string): string {
    for (const [ending, to] of FAMILIES) if (ending.test(word)) return word.replace(ending, to);
    return word;
}

/** The words of a name: `GitLabConnectDialog` → git, lab, connect, dialog. */
function partsOf(text: string): string[] {
    return text
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z\d]+/)
        .filter(Boolean);
}

/** `authorizationHeader` → authorization, header; `OIDC_AUTH_URI` → oidc, auth, uri. */
export function wordsOf(text: string): string[] {
    return partsOf(text).filter((word) => word.length > 1).map(stem);
}

/**
 * Two words of a name that prose writes as one: "gitlab" for `GitLab`,
 * "oauth" for `OAuthClient`, "websocket" for `WebSocket`. Within one name
 * only, never across the parts of a path.
 */
export function joinedOf(text: string): string[] {
    const joined: string[] = [];
    for (const name of text.split(/[^A-Za-z\d]+/)) {
        const parts = partsOf(name);
        for (let i = 0; i + 1 < parts.length; i++) joined.push(stem(`${parts[i]}${parts[i + 1]}`));
    }
    return joined;
}

/** English words that say nothing about the code. */
const STOP = new Set([
    "a", "an", "and", "any", "are", "as", "at", "be", "been", "both", "but", "by", "can", "could", "do",
    "does", "don", "each", "every", "for", "from", "has", "have", "how", "if", "in", "including", "into",
    "is", "it", "its", "itself", "just", "may", "more", "must", "no", "not", "of", "on", "once", "one",
    "only", "or", "other", "out", "over", "per", "so", "some", "such", "than", "that", "the", "their",
    "them", "then", "there", "these", "they", "this", "those", "through", "to", "too", "up", "upon", "via",
    "was", "way", "we", "were", "what", "when", "where", "whether", "which", "while", "who", "why", "will",
    "with", "within", "without", "would", "you", "your",
].map(stem));

/**
 * Words trace questions are put in ("list every function parameter"). Left
 * out of the prose's words, but still a value's name when it sits in a
 * function or class the question names: `params` in "Model.save params".
 * Quoted or written as code, they always count.
 */
const FRAMING = new Set([
    "argument", "back", "call", "called", "class", "classes", "code", "come", "deeper", "end", "exclude",
    "excluding", "field", "file", "find", "follow", "forward", "function", "go", "goes", "hold", "level",
    "line", "list", "method", "object", "outside", "parameter", "param", "pass", "passed", "passes", "path",
    "place", "project", "reach", "reaches", "read", "receive", "report", "return", "set", "stop", "store",
    "stored", "test", "trace", "use", "used", "value", "variable",
].map(stem));

/** Keywords say how code is written, not what it is about: `const` is no abbreviation of "constructor". */
const KEYWORDS = new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "declare",
    "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
    "function", "if", "implements", "import", "in", "instanceof", "interface", "is", "keyof", "let", "new",
    "null", "of", "private", "protected", "public", "readonly", "return", "static", "super", "switch",
    "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
].map(stem));

/** What a question asks about, taken apart. */
export type ParsedQuestion = {
    /** Every word to match, from its prose and its code. */
    words: Set<string>;
    /** Code it writes: identifiers, `a.b.c`, `x-editor-version`. */
    code: string[];
    /** What that code would be declared as: `post` of `ApiClient.post`. */
    names: Set<string>;
    /** Files and folders it names. */
    paths: string[];
    /** `file:line` addresses written into it. */
    addresses: { file: string; line: number }[];
    /** Names that may be a file's: `ApiClient` of `ApiClient.post`, `ShareSubscriptionNotificationsTask`. */
    places: Set<string>;
    /** Framing words the prose used (`param`, `field`): names only inside something the question names. */
    soft: Set<string>;
    /** It is about something thrown, which lands in a `catch`. */
    throws: boolean;
    /** Initials of runs of three or four words, which code may use as a word: `ssg` for "static site generation". */
    initials: string[];
    /** Names whose call's result it asks about: `validationFunc` in "the result of the `validationFunc` call". */
    results: Set<string>;
};

/**
 * Where a value ends, said in the question: "flows to X", "goes into X",
 * "becomes X", "is returned to X", "is sent to X", up to the next clause or
 * preposition. Not "passed to X" or a bare "sent to X", which say where the
 * value is: "the `clientSecret` sent to `gitlab.connect`". A dot inside code
 * (`gitlab.connect`) doesn't end the clause.
 */
const DESTINATION = new RegExp(
    String.raw`\b(?:(?:goes|go|flows?|ends?\s+up|(?:is\s+)?returned|returns|(?:is|are|gets?|got|being|was|were)\s+sent|['’]s\s+sent)\s+(?:to|into|in|at)|becomes?|reaches?)\b` +
    String.raw`(?:[^,;.?!]|\.(?=\S))*?(?=\s+(?:in|of|from|on|inside|within|via|through|for|when|while|before|after)\b|[,;?!]|\.(?!\S)|$)`,
    "gi",
);

const SOURCE = String.raw`[\w./@-]+\.[cm]?[jt]sx?`;

/**
 * Takes a question apart. What follows "until" says where the value should
 * end up, not where it starts, so it is left out; going forward, so is any
 * other place the question says it ends ("flows to X"). Going back, that place
 * is where the trace starts, so it stays. `project` holds the words of the
 * project's own name ("Outline's web app"), which name nothing in it.
 */
export function parseQuestion(text: string, project: string[] = [], direction: Direction = "forward"): ParsedQuestion {
    const until = text.search(/\buntil\b/i);
    let prose = until === -1 ? text : text.slice(0, until);
    if (direction === "forward") prose = prose.replace(DESTINATION, " ");
    const addresses: { file: string; line: number }[] = [];
    const paths: string[] = [];
    const spans: string[] = [];

    prose = prose.replace(new RegExp(`(${SOURCE}):(\\d+)(?::[\\w$#]+)?`, "g"), (_, file: string, line: string) => {
        addresses.push({ file, line: Number(line) });
        paths.push(file);
        return " ";
    });
    prose = prose.replace(/`([^`]+)`|"([^"\s]+)"|'([^'\s]+)'/g, (_, a?: string, b?: string, c?: string) => {
        spans.push(a ?? b ?? c ?? "");
        return " ";
    });
    prose = prose.replace(new RegExp(String.raw`[\w.@-]*\/[\w./@-]*|\b${SOURCE}\b`, "g"), (path) => {
        paths.push(path);
        return " ";
    });
    // A hyphenated name may be a file's, without its extension: "in hono-base".
    const hyphenated = prose.match(/\b[a-z][a-z\d]*(?:-[a-z\d]+)+\b/g) ?? [];
    // Code written as prose: `x-editor-version`, `ctx.state.auth`, `perform()`, `loadPublicShare`, `ApiClient`, `REQUEST_TIMEOUT`.
    prose = prose.replace(
        /\bx-[a-z\d][a-z\d-]*\b|\b[a-z][a-z\d]*(?:-[a-z\d]+){2,}\b|\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$#][\w$]*)+(?:\(\))?|\b[A-Za-z_$][\w$]*\(\)|\b[a-z]+[A-Z][\w$]*|\b[A-Z][a-z\d]+[A-Z][\w$]*|\b[A-Z][A-Z\d]*_[A-Z\d_]+\b/g,
        (token) => {
            spans.push(token);
            return " ";
        },
    );

    const code: string[] = [];
    for (const span of spans) {
        for (const piece of span.split(/[\s(),[\]{}<>=;:+*!?&|'"]+/)) {
            if (!piece) continue;
            if (piece.includes("/") || new RegExp(`^${SOURCE}$`).test(piece)) paths.push(piece);
            else if (!code.includes(piece)) code.push(piece);
        }
    }
    // In TypeScript a file is often named for its class or module.
    const places = new Set<string>();
    for (const piece of code) {
        if (piece.includes(".")) places.add(piece.split(".")[0]!);
        else if (/^[A-Z][a-z\d]+[A-Z]/.test(piece)) places.add(piece);
    }
    for (const name of hyphenated) places.add(name);

    const plain = wordsOf(prose).filter((word) => !STOP.has(word) && !project.includes(word));
    const words = new Set(plain.filter((word) => !FRAMING.has(word)));
    const soft = new Set(plain.filter((word) => FRAMING.has(word)));
    for (const piece of code) for (const word of wordsOf(piece)) words.add(word);
    const names = new Set(code.map((piece) => piece.replace(/^this\./, "").split(".").pop()!.replace(/^#/, "")).filter(Boolean));

    // Three or four words in a row, none short or empty: their initials may be
    // a word in the code. Matching keeps only those the code uses.
    const initials = new Set<string>();
    for (const clause of prose.split(/[,;:.?!()]+/)) {
        const run = clause.toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
        for (let size = 3; size <= 4; size++) {
            for (let i = 0; i + size <= run.length; i++) {
                const span = run.slice(i, i + size);
                if (span.some((word) => word.length < 3 || STOP.has(stem(word)))) continue;
                initials.add(span.map((word) => word[0]).join(""));
            }
        }
    }

    const asked = until === -1 ? text : text.slice(0, until);
    return {
        words, code, names, paths, addresses, places, soft,
        throws: /\b(throws?|thrown|catch|caught)\b/i.test(asked),
        initials: [...initials],
        results: resultsAsked(asked, names),
    };
}

/** A token as the name it writes: `'validationFunc'` → validationFunc, `this.load()` → load. */
const nameIn = (token: string) =>
    token.replace(/^[`'"(]+|[`'".,;:!?)]+$/g, "").replace(/['’]s$/, "").replace(/\(\)$/, "").replace(/^this\./, "").split(".").pop()!.replace(/^#/, "");

/**
 * Code the question writes whose call's result it asks about: "the result of
 * the user's `validationFunc` call", "the value returned by `load`", "what
 * `post` returns", "`fetch`'s output". Up to three words may come between.
 */
function resultsAsked(text: string, names: Set<string>): Set<string> {
    const results = new Set<string>();
    const before = /\b(?:(?:results?|return(?:ed)?\s+values?|outputs?)\s+of|(?:values?\s+)?returned\s+(?:by|from))\s+/gi;
    for (const match of text.matchAll(before)) {
        for (const token of text.slice(match.index! + match[0].length).split(/\s+/).slice(0, 4)) {
            const name = nameIn(token);
            if (names.has(name)) {
                results.add(name);
                break;
            }
            if (/[,;:.?!]$/.test(token)) break;
        }
    }
    const after = /(\S+?)(?:\s+call)?(?:\s+returns\b|['’]s\s+(?:results?|return\s+values?|outputs?)\b)/gi;
    for (const match of text.matchAll(after)) {
        const name = nameIn(match[1]!);
        if (names.has(name)) results.add(name);
    }
    return results;
}

/* ------------------------------------------------------------- the graph */

type Line = { file: string; line: number; code: string; words: string[] };

/** What matching needs from a graph, worked out once per graph. */
type Prepared = {
    /** Values a question can start from. */
    pool: GraphNode[];
    nameWords: Map<string, string[]>;
    /** How many values have each exact name, and each word in their names. */
    nameCount: Map<string, number>;
    nameDf: Map<string, number>;
    /** Every line a flow passes through, once. */
    lines: Line[];
    lineDf: Map<string, number>;
    fileWords: Map<string, string[]>;
    fileDf: Map<string, number>;
    files: number;
    /** `ApiClient` → the files called `ApiClient.ts`. */
    byBasename: Map<string, string[]>;
    /** The function or class each value sits in, filled as asked. */
    around: Map<string, GraphNode | null>;
    byStart: Map<string, GraphNode>;
    functionsIn: Map<string, GraphNode[]>;
    /** `file:line` → the values declared there. */
    declaredOn: Map<string, GraphNode[]>;
};

const preparedFor = new WeakMap<Graph, Map<boolean, Prepared>>();

/** Kinds that hold data a question could start from. A class or type is where data sits, not data. */
const STARTABLE = new Set(["function", "param", "variable", "field", "catch", "conditional"]);

/** A line's code without its strings and comments: words in a message aren't the code's words. */
function bareCode(code: string): string {
    return code.replace(/\/\/.*$/, " ").replace(/(["'`])(?:\\.|(?!\1).)*\1/g, " ");
}

function count(map: Map<string, number>, words: Iterable<string>): void {
    for (const word of new Set(words)) map.set(word, (map.get(word) ?? 0) + 1);
}

function prepare(graph: Graph, tests: boolean): Prepared {
    let byTests = preparedFor.get(graph);
    if (!byTests) preparedFor.set(graph, (byTests = new Map()));
    const cached = byTests.get(tests);
    if (cached) return cached;

    const inTests = (file: string) => !tests && isTestFile(relative(graph.root, file));
    const pool = graph.nodes.filter((node) => STARTABLE.has(node.kind) && !inTests(node.file));
    const nameWords = new Map<string, string[]>();
    const nameCount = new Map<string, number>();
    const nameDf = new Map<string, number>();
    const declaredOn = new Map<string, GraphNode[]>();
    for (const node of pool) {
        const words = [...new Set([...wordsOf(node.name), ...joinedOf(node.name)])];
        nameWords.set(node.id, words);
        const key = `${node.file}:${node.line}`;
        declaredOn.set(key, [...(declaredOn.get(key) ?? []), node]);
        nameCount.set(node.name, (nameCount.get(node.name) ?? 0) + 1);
        count(nameDf, words);
    }

    const seen = new Set<string>();
    const lines: Line[] = [];
    const lineDf = new Map<string, number>();
    for (const edge of graph.edges) {
        for (const occurrence of edge.occurrences) {
            const key = `${occurrence.file}:${occurrence.line}`;
            if (seen.has(key) || inTests(occurrence.file)) continue;
            seen.add(key);
            const words = [...new Set(wordsOf(bareCode(occurrence.code)))].filter((word) => !KEYWORDS.has(word));
            lines.push({ file: occurrence.file, line: occurrence.line, code: occurrence.code, words });
            count(lineDf, words);
        }
    }

    const fileWords = new Map<string, string[]>();
    const fileDf = new Map<string, number>();
    const byBasename = new Map<string, string[]>();
    for (const file of new Set([...pool.map((node) => node.file), ...lines.map((line) => line.file)])) {
        const path = relative(graph.root, file).replace(/\.[cm]?[jt]sx?$/, "");
        const words = [...new Set([...wordsOf(path), ...joinedOf(path)])];
        fileWords.set(file, words);
        count(fileDf, words);
        const name = basename(file).replace(/\.[cm]?[jt]sx?$/, "");
        byBasename.set(name, [...(byBasename.get(name) ?? []), file]);
    }

    const byStart = new Map(graph.nodes.map((node) => [`${node.file}:${node.start}`, node]));
    const functionsIn = new Map<string, GraphNode[]>();
    for (const node of graph.nodes) {
        if (node.kind !== "function" || node.endLine === undefined) continue;
        const list = functionsIn.get(node.file) ?? [];
        if (list.length === 0) functionsIn.set(node.file, list);
        list.push(node);
    }

    const prepared: Prepared = {
        pool, nameWords, nameCount, nameDf, lines, lineDf, fileWords, fileDf,
        files: fileWords.size, byBasename, around: new Map(), byStart, functionsIn, declaredOn,
    };
    byTests.set(tests, prepared);
    return prepared;
}

/** The function or class a value sits in: a parameter's function, a field's or method's class, else the innermost function around its line. */
function aroundOf(prepared: Prepared, index: GraphIndex, node: GraphNode): GraphNode | undefined {
    const known = prepared.around.get(node.id);
    if (known !== undefined) return known ?? undefined;
    let found: GraphNode | undefined = index.ownerOf.get(node.id);
    const classAt = node.fieldOf ?? node.methodOf;
    if (!found && classAt !== undefined) found = prepared.byStart.get(`${node.file}:${classAt}`);
    if (!found) {
        for (const fn of prepared.functionsIn.get(node.file) ?? []) {
            if (fn === node || fn.line > node.line || fn.endLine! < node.line) continue;
            if (!found || fn.line > found.line) found = fn;
        }
    }
    prepared.around.set(node.id, found ?? null);
    return found;
}

/** Rarity: a word on every value counts for nothing, one on a single value for most. */
const rarity = (df: number, total: number) => Math.log((total + 1) / (df + 1));

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* -------------------------------------------------------------- matching */

/**
 * Every value and line the question could start from, best first. Values
 * must match by name (a word, an abbreviation, or the exact name the question
 * writes); lines by two words of their code, or by code the question writes.
 * A line a matched value is declared on adds to that value instead.
 */
export function rankStarts(graph: Graph, index: GraphIndex, question: string, options: AskOptions = {}): Start[] {
    const prepared = prepare(graph, options.tests ?? false);
    const asked = parseQuestion(question, wordsOf(basename(graph.root)), options.direction);
    const backward = options.direction === "backward";
    const values = prepared.pool.length;
    const lines = prepared.lines.length;
    const ofName = (word: string) => rarity(prepared.nameDf.get(word) ?? 0, values);
    const ofLine = (word: string) => rarity(prepared.lineDf.get(word) ?? 0, lines);
    const ofFile = (word: string) => rarity(prepared.fileDf.get(word) ?? 0, prepared.files);
    /** The most one word of a name can count here: what `BONUS` is measured in. */
    const unit = rarity(0, values);

    // Initials the code uses as a word count as one: "static site generation" → `ssg`.
    for (const word of asked.initials) {
        if (prepared.nameDf.has(word) || prepared.fileDf.has(word)) asked.words.add(word);
    }

    // `res` for "result", `auth` for "authorization": code shortens what prose spells out.
    const longer = new Map<string, string | undefined>();
    const abbreviates = (word: string): string | undefined => {
        if (word.length < 3 || asked.words.has(word)) return undefined;
        if (!longer.has(word)) longer.set(word, [...asked.words].find((long) => shortens(word, long)));
        return longer.get(word);
    };

    // `validator` for "validation": the question word of the same family, if another spelling.
    const families = new Map<string, string>();
    for (const word of asked.words) if (!families.has(familyOf(word))) families.set(familyOf(word), word);
    const kin = (word: string): string | undefined => {
        if (asked.words.has(word)) return undefined;
        const other = families.get(familyOf(word));
        return other !== undefined && other !== word ? other : undefined;
    };

    const rel = (file: string) => relative(graph.root, file);
    const atAddress = (file: string, line: number) =>
        asked.addresses.some((address) => address.line === line && (rel(file) === address.file || rel(file).endsWith(`/${address.file}`)));

    /** Files the question names by their class or module: `ApiClient.ts` for `ApiClient.post`. */
    const namedFiles = new Set([...asked.places].flatMap((place) => prepared.byBasename.get(place) ?? []));

    /** In a named file or folder, plus the question's words in its path. */
    const fileScore = (file: string, matched: string[]): number => {
        const path = rel(file);
        let named = namedFiles.has(file) ? BONUS.namedFile * unit : 0;
        for (const spec of asked.paths) {
            const clean = spec.replace(/^\.?\//, "").replace(/\/$/, "");
            if (!clean) continue;
            if (path === clean || path.endsWith(`/${clean}`)) named = Math.max(named, BONUS.namedFile * unit);
            else if (path.startsWith(`${clean}/`) || path.includes(`/${clean}/`)) named = Math.max(named, BONUS.namedFolder * unit);
        }
        if (named > 0 && named === BONUS.namedFile * unit) matched.push("the file named");
        else if (named > 0) matched.push("the folder named");
        let words = 0;
        for (const word of prepared.fileWords.get(file) ?? []) {
            if (asked.words.has(word)) words += WEIGHT.fileWord * ofFile(word);
            else if (kin(word)) words += WEIGHT.fileWord * WEIGHT.family * ofFile(word);
        }
        return named + words;
    };

    const flows = (node: GraphNode) => backward
        ? index.incoming.has(node.id) || (node.returns?.length ?? 0) > 0
        : index.outgoing.has(node.id) || index.returnedBy.has(`${node.file}:${node.start}`);

    /**
     * The question names this function or class: by its exact name, or by at
     * least half the words of it (`authMiddleware` in "authentication
     * middleware"), not one word it shares (`validateHost` in "validate").
     */
    const named = (node: GraphNode) => {
        if (asked.names.has(node.name)) return true;
        const words = wordsOf(node.name);
        const hits = words.filter((word) => asked.words.has(word) || kin(word) || abbreviates(word)).length;
        return hits > 0 && hits * 2 >= words.length;
    };

    const found: Start[] = [];
    const valuesOn = new Map<string, Start[]>();
    /** Each value's match by its own name, before what's around it adds. */
    const own = new Map<string, number>();
    for (const node of prepared.pool) {
        let score = 0;
        const matched: string[] = [];
        for (const word of prepared.nameWords.get(node.id)!) {
            if (asked.words.has(word)) {
                score += ofName(word);
                matched.push(word);
                continue;
            }
            const kinWord = kin(word);
            if (kinWord) {
                score += WEIGHT.family * ofName(word);
                matched.push(`${word}~${kinWord}`);
                continue;
            }
            const long = abbreviates(word);
            if (long) {
                score += WEIGHT.abbreviation * ofName(word);
                matched.push(`${word}≈${long}`);
            }
        }
        if (asked.names.has(node.name)) {
            score += rarity(prepared.nameCount.get(node.name) ?? 0, values);
            matched.push(`\`${node.name}\``);
        }
        // A framing word as a name: `params` in "Model.save params", if it sits in `save`.
        const soft = prepared.nameWords.get(node.id)!.filter((word) => asked.soft.has(word) && !asked.words.has(word));
        if (soft.length > 0) {
            const around = aroundOf(prepared, index, node);
            if (around && named(around)) {
                for (const word of soft) {
                    score += ofName(word);
                    matched.push(word);
                }
            }
        }
        // An address the question gives is kept even with nothing to trace: it was asked for.
        const given = atAddress(node.file, node.line);
        if (given) {
            score += BONUS.address * unit;
            matched.push("the address given");
        }
        if (score === 0 || (!given && !flows(node))) continue;
        own.set(node.id, score);

        const around = aroundOf(prepared, index, node);
        if (around) {
            let inside = 0;
            for (const word of new Set([...wordsOf(around.name), ...joinedOf(around.name)])) {
                if (matched.includes(word)) continue;
                if (asked.words.has(word)) inside += WEIGHT.context * ofName(word);
                else if (kin(word)) inside += WEIGHT.context * WEIGHT.family * ofName(word);
            }
            if (asked.names.has(around.name)) inside += WEIGHT.context * rarity(prepared.nameCount.get(around.name) ?? 0, values);
            if (inside > 0) {
                score += inside;
                matched.push(`in ${around.name}`);
            }
        }
        score += fileScore(node.file, matched);
        if (asked.throws && node.kind === "catch") {
            score += BONUS.caught * unit;
            matched.push("catches it");
        }
        const start: Start = { node, file: node.file, line: node.line, score, matched, container: around };
        found.push(start);
        const key = `${node.file}:${node.line}`;
        valuesOn.set(key, [...(valuesOn.get(key) ?? []), start]);
    }

    const tokens = asked.code
        .filter((token) => token.length > 1)
        .map((token) => ({ token, pattern: new RegExp(`(^|[^\\w$])${escape(token)}($|[^\\w$])`) }))
        .map((entry) => {
            const carriers = prepared.lines.filter((line) => entry.pattern.test(line.code)).length;
            const specific = /[-./]/.test(entry.token) ? WEIGHT.verbatim : 1;
            return { ...entry, carriers, rarity: rarity(carriers, lines), weight: specific * rarity(carriers, lines) };
        });
    /** Lines with one word in common, kept in case they sit near a place the question writes. */
    const weak: { line: Line; score: number; matched: string[] }[] = [];
    for (const line of prepared.lines) {
        let score = 0;
        let words = 0;
        let exact = false;
        const matched: string[] = [];
        for (const word of line.words) {
            if (asked.words.has(word)) {
                score += WEIGHT.line * ofLine(word);
                matched.push(word);
                words++;
                continue;
            }
            const long = abbreviates(word);
            if (long) {
                score += WEIGHT.line * WEIGHT.abbreviation * ofLine(word);
                matched.push(`${word}≈${long}`);
                words++;
            }
        }
        for (const { token, pattern, weight } of tokens) {
            if (!pattern.test(line.code)) continue;
            score += weight;
            matched.push(`\`${token}\``);
            exact = true;
        }
        if (atAddress(line.file, line.line)) {
            score += BONUS.address * unit;
            matched.push("the address given");
            exact = true;
        }
        if (!exact && words < 2) {
            if (words === 1) weak.push({ line, score, matched });
            continue;
        }
        score += fileScore(line.file, matched);

        const declared = valuesOn.get(`${line.file}:${line.line}`);
        if (declared) {
            for (const value of declared) {
                value.score = Math.max(value.score, score);
                for (const word of matched) if (!value.matched.includes(word)) value.matched.push(word);
            }
            continue;
        }
        found.push({ file: line.file, line: line.line, score, matched });
    }

    // A value the question names inside a function or class it also names is
    // what it asks about: "the `data` argument of `ApiClient.post`" means
    // `data`, not `post`. It counts its container's match on top of its own.
    const valueOf = new Map(found.flatMap((start) => (start.node ? [[start.node.id, start] as const] : [])));
    for (let pass = 0; pass < 2; pass++) {
        for (const start of found) {
            const container = start.container && valueOf.get(start.container.id);
            if (!container || !named(container.node!)) continue;
            const inherited = container.score + (own.get(start.node!.id) ?? 0);
            if (inherited <= start.score) continue;
            start.score = inherited;
            if (!start.matched.includes(`in ${container.node!.name}`)) start.matched.push(`in ${container.node!.name}`);
        }
    }

    // "The result of the `validationFunc` call" means the value set from
    // `validationFunc(…)`, not the parameter that holds the function: it counts
    // the call's match, and a share of it again, on top of its own. Only for a
    // call through a value that holds a function, or one the code doesn't
    // declare: a declared function's own trace already follows what it
    // returns, to every caller. A call made in more than a few places counts
    // only inside something the question names, since it isn't clear which.
    for (const name of asked.results) {
        const call = new RegExp(`(^|[^\\w$])${escape(name)}\\s*(?:<[^<>()]*>)?\\s*\\(`);
        const sites = new Map<string, { file: string; line: number }>();
        for (const line of prepared.lines) if (call.test(bareCode(line.code))) sites.set(`${line.file}:${line.line}`, line);
        const callees = found.filter((start) => start.node?.name === name);
        for (const file of new Set(callees.map((start) => start.file))) {
            (sourceOf(graph, file) ?? []).forEach((text, i) => {
                if (call.test(bareCode(text))) sites.set(`${file}:${i + 1}`, { file, line: i + 1 });
            });
        }
        const sameName = prepared.pool.filter((node) => node.name === name);
        const declared = sameName.some((node) => node.kind === "function");
        const exact = rarity(prepared.nameCount.get(name) ?? 0, values);
        const callee = Math.max(exact, ...callees.map((start) => start.score));
        const label = `set from \`${name}()\``;
        for (const [site, { file, line }] of sites) {
            const holder = sameName.some((node) => node.kind !== "function" && node.file === file && node.line <= line);
            if (declared && !holder) continue;
            for (const node of prepared.declaredOn.get(site) ?? []) {
                if (node.name === name || !flows(node)) continue;
                const around = aroundOf(prepared, index, node);
                if (sites.size > NEAR_FEW && !(around && named(around))) continue;
                const score = callee + (own.get(node.id) ?? 0) + WEIGHT.context * exact;
                const known = valueOf.get(node.id);
                if (known) {
                    known.score = Math.max(known.score, score);
                    if (!known.matched.includes(label)) known.matched.push(label);
                    continue;
                }
                const start: Start = { node, file: node.file, line: node.line, score, matched: [label], container: around };
                found.push(start);
                valueOf.set(node.id, start);
            }
        }
    }

    // Code right after a rare piece of code the question writes is where it
    // points: the arguments after `loadPublicShare(`, the handler after
    // "documents.update". Found in the source, since a route's name or a
    // call's line need not carry any flow.
    const marks = tokens.filter((token) => token.carriers <= Math.max(NEAR_FEW, lines / NEAR_SHARE));
    if (marks.length > 0) {
        const best = [...found].sort((a, b) => b.score - a.score).slice(0, NEAR_FILES_FROM);
        const placesIn = new Map<string, { line: number; token: string; weight: number }[]>();
        for (const file of new Set([...best.map((start) => start.file), ...namedFiles])) {
            const at: { line: number; token: string; weight: number }[] = [];
            (sourceOf(graph, file) ?? []).forEach((text, i) => {
                for (const mark of marks) if (mark.pattern.test(text)) at.push({ line: i + 1, token: mark.token, weight: mark.rarity });
            });
            if (at.length > 0) placesIn.set(file, at);
        }
        // Near means after a mention, on a line that isn't one: a line with the
        // code on it has already counted it.
        const nearness = (file: string, line: number) => {
            let closest: { bonus: number; token: string } | undefined;
            const own = sourceOf(graph, file)?.[line - 1] ?? "";
            for (const place of placesIn.get(file) ?? []) {
                const distance = line - place.line;
                if (distance <= 0 || distance > NEAR_LINES) continue;
                if (marks.some((mark) => mark.token === place.token && mark.pattern.test(own))) continue;
                const bonus = WEIGHT.near * place.weight * (1 - distance / (NEAR_LINES + 1));
                if (!closest || bonus > closest.bonus) closest = { bonus, token: place.token };
            }
            return closest;
        };
        for (const start of found) {
            const near = nearness(start.file, start.line);
            if (!near) continue;
            start.score += near.bonus;
            start.matched.push(`near \`${near.token}\``);
        }
        for (const { line, score, matched } of weak) {
            if (valuesOn.has(`${line.file}:${line.line}`)) continue;
            const near = nearness(line.file, line.line);
            if (!near) continue;
            const all = [...matched];
            const total = score + fileScore(line.file, all) + near.bonus;
            all.push(`near \`${near.token}\``);
            found.push({ file: line.file, line: line.line, score: total, matched: all });
        }
    }

    return found.sort((a, b) =>
        b.score - a.score || Number(!a.node) - Number(!b.node) || a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * The first start is clear when it scores `CLEAR_RATIO` times the best one
 * that could be meant instead: the function it sits in, or a line it is
 * declared on, is no rival.
 */
export function isClear(ranked: Start[]): boolean {
    const [first, ...rest] = ranked;
    if (!first) return false;
    const rival = rest.find((start) =>
        !(first.container && start.node?.id === first.container.id) && !(start.file === first.file && start.line === first.line));
    return !rival || first.score >= CLEAR_RATIO * rival.score;
}

/** The best starts for a question, and whether the first is clear enough to trace. */
export function ask(graph: Graph, index: GraphIndex, question: string, options: AskOptions = {}): Asked {
    const ranked = rankStarts(graph, index, question, options);
    return { starts: ranked.slice(0, ASK_LIMIT), total: ranked.length, clear: isClear(ranked) };
}

/* ---------------------------------------------------------------- output */

/** The address to paste back: `file:line:name` for a value, `file:line` for a line. */
export function startAddress(graph: Graph, start: Start): string {
    return start.node ? `${where(graph, start.node)}:${start.node.name}` : `${relative(graph.root, start.file)}:${start.line}`;
}

type Sources = { read: (file: string) => string | undefined; lines: Map<string, string[] | null> };

/** Each graph's own source text, so graphs in one process never mix theirs. */
const sourcesOf = new WeakMap<Graph, Sources>();

/** Reads this graph's source text through `read` instead of from the disk: a
 *  live graph quotes the text it was built from. */
export function readSourcesFrom(graph: Graph, read: Sources["read"]): void {
    sourcesOf.set(graph, { read, lines: new Map() });
}

/** A file's lines, read from the project when it is there. */
function sourceOf(graph: Graph, file: string): string[] | null {
    let sources = sourcesOf.get(graph);
    if (!sources) sourcesOf.set(graph, sources = { read: (path) => readFileSync(path, "utf8"), lines: new Map() });
    let lines = sources.lines.get(file);
    if (lines === undefined) {
        try {
            lines = sources.read(file)?.split("\n") ?? null;
        } catch {
            lines = null;
        }
        sources.lines.set(file, lines);
    }
    return lines;
}

const sourceLine = (graph: Graph, file: string, line: number): string | undefined => sourceOf(graph, file)?.[line - 1];

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** What the list's commands repeat: the graph that was read, and flags such as `--back`. */
export type ListOptions = { graphPath?: string; flags?: string[] };

/**
 * The list a question gets: each start's address, kind, what it matched, its
 * line of code, and the exact command that traces it. Agents retyping an
 * address tend to drop its name (`file:line`), which on a line declaring
 * several values traces the first of them; a whole command gets copied as is.
 */
export function formatStarts(graph: Graph, question: string, asked: Asked, options: ListOptions = {}): string[] {
    const of = asked.total > asked.starts.length ? ` (${asked.starts.length} of ${asked.total})` : "";
    const graphPath = options.graphPath ?? "graph.json";
    const rest = [/\s/.test(graphPath) ? JSON.stringify(graphPath) : graphPath, ...(options.flags ?? [])].join(" ");
    const out = [`vena-trace: best matches for "${cut(question, 100)}"${of}:`];
    asked.starts.forEach((start, i) => {
        out.push(`  ${i + 1}. ${startAddress(graph, start)} [${start.node?.kind ?? "line"}] — ${start.matched.join(", ")}`);
        const code = sourceLine(graph, start.file, start.line)?.trim();
        if (code) out.push(`       ${cut(code, 120)}`);
        out.push(`       → vena-trace ${startAddress(graph, start)} ${rest}`);
    });
    return out;
}
