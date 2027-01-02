# vena

Formerly named 'flowdata', it traces how data flows through a TypeScript/JavaScript codebase, and lets you trace any value forward or backward from the terminal.

Run it in a project and vena parses every file, resolves scope, links uses to declarations across files (following re-exports and tsconfig `paths` aliases), and follows values as they flow from one variable into another. Then ask where any value came from, or where it ends up (including where it leaves your code: a log line, an email, a call into a package), and under what conditions.

Pain point it solves: As the codebase for my project, Resurface, grew, it eventually became harder for me to create a mental map in my head of all the input/output data. With AI agents writing more and more of the code, that map gets lost faster. So, I started this project and am actively working on it.

<!-- ![vena graph](./docs/demo.png) -->

## Install

Requires [Bun](https://bun.sh).

```bash
git clone https://github.com/temal07/vena
cd vena
bun install
bun link        # puts `vena`, `vena-trace`, `vena-flow`, `vena-map` and `vena-mcp` on your PATH
```

## Usage

### 1. Build the graph

```bash
cd your-project
vena [output.json]
```

vena scans for `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, and `.cjs` files, analyzes them, and writes the graph to `graph.json` (or the path you pass). It reports how long the build took, any files it couldn't parse, any in-project imports it couldn't link, and how many edges are proven versus inferred.

### 2. Trace a value

```bash
vena-trace <target> [graph.json] [--back] [--strict] [--depth N] [--max N]
                                 [--plain | --pretty] [--tests] [--open | --html FILE] [--values]
```

`<target>` can be:

| Form | Example | Means |
| --- | --- | --- |
| `file:line:name` | `imports.ts:25:candidate` | the declaration named `candidate` on that line (the most precise form) |
| `file:line` | `compose.ts:38` | whatever is declared on that line, or the flow through the line if nothing is |
| `file:name` | `compose.ts:res` | the declaration with that name in that file |
| `name` | `res` | any declaration with that name |

If several declarations match, vena traces the first and lists the others with addresses you can paste straight back. If the line in a `file:line:name` is a little off, it picks the nearest declaration with that name.

By default vena-trace answers **where does this value go?** `--back` asks **where did it come from?**

#### In a terminal: the readable layout

```
$ vena-trace imports.ts:25:candidate --depth 3

candidate  variable · src/scripts/analyse/imports.ts:25
  = base + extension

  made from
    extension  variable  :24
               = one of IMPORT_EXTENSIONS
               from IMPORT_EXTENSIONS :8 = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]
    base       param of resolveImport()  :17
               passed in as source :111 · candidate src/scripts/analyse/index.ts:150 · binding.source src/scripts/analyse/index.ts:255

Where it goes  · 3 places in 2 files, +1 in tests (--tests)
└─ returned by resolveImport()  :26
   │  only if not files.has(base) and files.has(candidate)
   ├─ next  :111  = resolveImport(source, analysedFiles)
   │  │  only if source
   │  ├─ into resolveExportedName(file)  :82
   │  │     only if next
   │  └─ returned by follow()  :112
   │        only if next
   └─ resolvedSource  src/scripts/analyse/index.ts:255  = resolveImport(binding.source!, analysedFiles)
      │  only if binding.kind === "import"
      └─ into resolveExportedName(file)  src/scripts/analyse/imports.ts:82
            only if resolvedSource
```

It shows:

- **what the value is made from**, one step further back, so you can see what `base` and `extension` are;
- **where the value goes**, as a tree;
- **the conditions** each step happens under.

To keep it short:

- a file name is written only when it changes;
- a branch that was already shown is pointed back to rather than repeated;
- steps into test files are folded into a count (`--tests` shows them).

#### Piped, or with `--plain`: the layout agents read

```
$ vena-trace compose.ts:38 --back --plain

res [variable] (compose.ts:38)
  <- via `res = await onError(err, context)` err [catch] (compose.ts:52) ~inferred
  <- via `res = await handler(context, () => dispatch(i + 1))` handler [variable] (compose.ts:40)
  <- via `res = await onNotFound(context)` context [param] (compose.ts:20) ~inferred
  <- via `res = await onError(err, context)` onError [param] (compose.ts:17)
  <- via `res = await onNotFound(context)` onNotFound [param] (compose.ts:18)
```

This layout puts one step on each line and spells out every label. It's the default whenever the output isn't going to a terminal, which is how an AI agent running vena-trace sees it.

#### In your browser: `--open`

```bash
vena-trace imports.ts:25:candidate --open
```

This opens the trace as a flow diagram, left to right like a workflow:

- **What it's made from** feeds into **the value**, which flows on to **where it goes** (with `--back`, the sources flow into the value).
- **Conditions** sit on the step they apply to.
- **Branches** open two levels deep at first; each card with more after it has a button to show the rest, and **Expand all** opens everything.
- **Click any card** to see the code around that line, open it in your editor (VS Code, Cursor or Windsurf), or copy the command that traces from there.

The page is a single file with nothing to install and no server, and it works offline. `--html FILE` writes it somewhere instead of opening it.

#### Real values: `--values`

```bash
vena-trace cart.ts:4:total --values          # in the terminal
vena-trace cart.ts:4:total --values --open   # on the page
```

`--values` runs your tests and shows what each step actually held:

```
total  variable · src/cart.ts:4
  = item.price * item.qty
  e.g. 10, 3, 100 · 3 times

Where it goes  · 3 places in 1 file
└─ returned by lineTotal()  :5
   │  e.g. 10, 3, 100 · 3 times
   └─ sum  :9  = lineTotal(item)
      │  e.g. 0, 10, 13, 100 · 5 times
      ├─ discount  :11  = sum * 0.1
      │  │  only if coupon === "TEN"
      │  │  e.g. 0, 10 · 2 times
      │  └─ returned by cartTotal()  :12
      │     │  e.g. 13, 90 · 2 times
      │     └─ owed  :16  = cartTotal(items)
      │        │  never ran in tests
```

"Never ran in tests" is worth knowing too: no test reaches that step.

How it works:

- vena puts a small probe at each step of this one trace: after a variable is declared or reassigned, where a parameter arrives, and on each `return`.
- It runs your tests with those probes in place, and keeps a short preview of the first few different values at each step.
- The probes are added in memory as the tests load your files. Nothing on disk changes, and nothing is kept afterwards.

Values come from `bun test` for now. If your `package.json` has a `"test"` script that starts with `bun test`, vena uses it (so `"test": "bun test ./src/tests"` runs just those tests); otherwise it runs `bun test`. Variables, parameters, `catch` blocks and returns can be watched. Functions, classes and fields can't yet.

#### Flags

| Flag | Does |
| --- | --- |
| `--back` | trace backward: where did this value come from? |
| `--strict` | proven steps only. A step marked `~inferred` passed through a call vena couldn't resolve, so it's assumed rather than proven. |
| `--depth N` | maximum steps along one path (default 8) |
| `--max N` | maximum steps printed in total (default 200) |
| `--pretty` / `--plain` | force the readable or the plain layout |
| `--tests` | show steps into test files instead of folding them into a count |
| `--open` | show the trace as a flow diagram in your browser |
| `--html FILE` | write that page to `FILE` instead of opening it |
| `--values` | run your tests (`bun test`) and show the real values each step held |

### 3. See the whole project: `vena-map` (experimental)

```bash
cd your-project
vena-map            # in the terminal
vena-map --open     # as a page in the browser
```

`vena-map` gives the broad picture instead of one value's trace:

- **where things start**: a function of yours handed to outside code (a route handler, an event listener, a timer), or a file nothing imports;
- **the functions each start goes through**;
- **where data leaves your code**: calls into packages, Node or Bun, or the browser.

It builds its picture when you run it and doesn't need `graph.json`. `--html FILE` writes the page somewhere instead of opening it, and `--tests` counts test files as part of the project.

#### `vena-flow`: the big picture first (new)

```bash
cd your-project
vena-flow           # opens in the browser
```

One screen with the project's main parts (at most nine, chosen from its folders), arrows for the data that moves between them, and the outside code data comes in from and goes out to. Click a part, an arrow or a name to see what moves and the lines of code behind it. Dashed arrows are mostly guesses. Files git ignores are left out. So are tests and separate packages nothing else uses; the page lists those, and the imports it couldn't follow.

**Ask about the code** in the box at the top, like "how does a booking get saved?". The parts involved light up, the steps are numbered, and each one links to its line. The [Claude Code](https://claude.com/claude-code) installed on your computer answers, so the code it reads goes to Claude and questions count towards your usage (`--model NAME` picks the model; the default is `sonnet`). It can read the project and use Vena, but not edit, run commands or go online. Vena drops any step that points at a line that doesn't exist; it doesn't check that the explanation is right. After the first question the box moves into a sidebar with the whole conversation: drag its edge to resize it, or its top bar to move it to the other side. Keep `vena-flow` running while you ask, and press Ctrl+C to stop it.

`--html FILE` writes the page instead of opening it, without the question box. Opening a part to see its files and functions isn't there yet.

### 4. Let Claude Code use it: `vena-mcp`

`vena-mcp` is a small MCP server that gives Claude Code two tools on top of a graph:

- **`vena_find`**: a question in plain words, like "the 'amount' argument of 'Invoice.charge'". It lists the best matches with their addresses and traces the first when it's clearly ahead.
- **`vena_trace`**: an address (`file:line:name`, `file:name` or `file:line`), traced the same way `vena-trace` does.

Both take `back: true` to ask where a value comes from, and `depth`, `max` and `tests` like the flags of the same names. Under the hood each runs `vena-trace --plain`, so the answers are the same as on the command line.

To set it up, build a graph of your project, then add the server from that project's folder:

```bash
cd your-project
vena                                                  # writes graph.json
claude mcp add vena -- vena-mcp "$PWD/graph.json"
```

Without `bun link`, point at the file instead: `claude mcp add vena -- bun /path/to/vena/src/scripts/mcp/server.ts "$PWD/graph.json"`. The server is added for this project only (Claude Code's default `local` scope); pass `-s user` to `claude mcp add` to have it everywhere, but the graph is still one project's. Run `vena` again after big changes so the graph stays current; the server reads the file on every call, so there's no need to restart it.

#### A graph that keeps up with edits: `--live`

While agents are editing, a graph file is out of date after the first save. With `--live` there is no file and nothing to rebuild:

```bash
cd your-project
claude mcp add vena -- vena-mcp --live "$PWD"
```

- Every answer includes every edit saved before the question, whoever made it. All agents working in the same folder share one graph, held by one background process, which ends after 30 minutes without a question.
- Each answer starts with how current it is: `vena: live graph, with every edit saved up to 14:03:22.`
- A file that doesn't parse, because someone is halfway through writing it, keeps its last good version, and the answer names it as stale.
- On Cal (about 5,000 files) the first answer takes about 10 s, one right after an edit about 2 s, and one with nothing changed about 0.1 s. The process holds about 2 GB there.
- Agents in separate git worktrees are in separate folders, so each worktree has its own graph.

## Does it help AI agents?

The benchmark asked models to find every place a value flows to, on two open-source TypeScript repos (Hono and Outline). Each question was run 3 times with vena-trace available and 3 times without.

On **long chains across many files** (5 questions), every model found more of the right places:

| Model | Correct places found, without → with vena | Cost per question |
| --- | --- | --- |
| Opus | 88% → 96% | $0.135 → $0.148 |
| Sonnet | 76% → 85% | $0.054 → $0.039 |
| Haiku | 80% → 95% | $0.009 → $0.009 |

Haiku with vena beat Opus without it, at about 1/15 of the cost.

On **shorter chains** (10 questions), the models already found nearly everything on their own, and vena added little.

This is a small benchmark, built by the author, so treat it as early evidence. The setup and runner are in [`bench/README.md`](bench/README.md).

## Where things live

| Path | What's there |
| --- | --- |
| [`src/scripts/`](src/scripts/README.md) | The code. **Start with [`src/scripts/README.md`](src/scripts/README.md)** for a guided tour. |
| `src/scripts/engine/` | Walks one parsed file and records every declaration, every use, and which declarations each use feeds. `walk.ts` is the walk itself; `nodes/` has one handler per kind of syntax. |
| `src/scripts/analyse/` | The project-wide pipeline: find the files, run the engine on each one, link imports across files, and build the graph. |
| `src/scripts/query/` | `vena-trace`: reading the graph, resolving a target, the traversal, and the layouts: `plain.ts` for agents, and for people `view.ts` (what to show), drawn by `pretty.ts` in the terminal and `html.ts` in the browser. |
| `src/scripts/mcp/` | `vena-mcp`: the MCP server (`server.ts`). |
| `src/scripts/live/` | The graph behind `vena-mcp --live`: keeping it current (`project.ts`), the background process that holds it (`server.ts`), and how agents find that process (`client.ts`, `address.ts`). |
| `src/scripts/overview/` | `vena-flow`: the main parts of a project and the data between them (`build.ts`), its page, the local server behind it (`serve.ts`), and the questions passed to Claude Code (`assistant.ts`). |
| `src/scripts/map/` | `vena-map`: the broad map of a project (`build.ts`) and its page. |
| `src/scripts/values/` | `--values`: which steps to watch, the probes (`instrument.ts`), the test-run preload that records values (`preload.ts`), and short previews of them. |
| `src/scripts/flow.ts` | The `vena` command. |
| [`src/tests/`](src/tests) | The test suite, by topic; `engine/` and `query/` have shared fixtures in `helpers.ts`. |
| [`bench/`](bench/README.md) | The agent benchmark: questions, answer keys, runner and scorer. |
| [`src/mds/`](src/mds) | Project docs: [`NOTES.md`](src/mds/NOTES.md) (living dev notes: feature status, known gaps, decisions), [`ARCHITECTURE.md`](src/mds/ARCHITECTURE.md), [`BENCHMARK.md`](src/mds/BENCHMARK.md) and [`CLAUDE.md`](src/mds/CLAUDE.md). |

## Testing

```bash
bun run test
```

That runs `bun test ./src/tests`. A bare `bun test` also picks up the test files inside the benchmark repos under `bench/repos/`.

## Status

Early and under active development.

**Works today:**
- multi-file extraction of `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs` and `.cjs`;
- scope resolution with forward references;
- cross-file import linking through re-export chains, tsconfig/jsconfig `paths` aliases, and package names in the same monorepo (`@acme/email/templates/invite`), read from each `package.json`;
- data flow within and across functions (argument → parameter → return → call site), where each value comes back out only through the call it went in by;
- calls into code vena can't read (a package, Node, the browser) whose result nothing uses, like `logger.warn(url)` or `await mailer.send({ to })`: the value ends at that call, so the trace shows where it leaves your code instead of stopping short;
- JSX: `<Card title={t}>{body}</Card>` passes `t` to `Card`'s `title` and `body` to its `children`, across files, through spreads (`{...props}`), dotted names (`<Menu.Item>`) and components passed in as props. Built-in tags (`<div>`) call nothing. `createElement(Card, props, child)` from `react` counts as `<Card {...props}>{child}</Card>`;
- arrow functions, including ones that return an expression directly (`(x) => x.id`);
- classes:
  - method calls resolved by receiver, where the receiver's class can be known;
  - calls on a value typed as an interface or abstract class, which reach the method in every class that implements it (marked `~inferred` when there is more than one);
  - instance fields (`this.x = y`);
  - constructors through `new` and `super`;
  - all of the above for classes imported from other files;
- plain objects: a value written onto one (`o.k = v`) is stored in it, including objects whose type is imported, and objects imported from another file;
- functions passed around as values: a call through an object (`handlers.onSave(x)`, `handlers[k](x)`), a callback parameter (`f(v)`), a field (`this.handler(v)`) or a function another one returned reaches the functions that can be there (marked `~inferred` when there is more than one);
- functions wrapped by a package (`memo(fn)`, `forwardRef(fn)`, `useCallback(fn)`): using the result is taken to call the function inside, always marked `~inferred`;
- what arrives at each step (the value itself, a property of it, the value stored inside something, or a call's result), and which property;
- values inside objects, followed by property path: a value stored at `o.auth.url` comes back out only through a read of `.auth.url` (or of `o` as a whole), through destructuring (`const { url } = …`), spreads (`{ ...{ k: v } }`), returns (`return o.auth`) and returned objects (`return { auth }`), up to 4 properties deep;
- collections: a value put into an array, Set or Map (`push`, `add`, `set`, an array literal) comes back out as an element (`xs[i]`, `get`, `pop`, `for…of`, `map`/`forEach`, `[a, b] = xs`); an array literal keeps each element at its position; `.length`, `.size` and checks (`has`, `includes`, `indexOf`) carry none of the value;
- promises: `p.then(cb)` hands p's value to an inline `cb`, and gives back what `cb` returns; `.catch` and `.finally` pass the value on;
- the conditions a value moves under (`if`, `&&`, early returns), kept apart from the values themselves: in `return x ? a : b`, `x` only decides which one comes back;
- forward and backward tracing with `vena-trace`: a readable layout and a flow diagram in the browser for people, and a plain layout for agents;
- the same answers as MCP tools (`vena-mcp`), from a graph file or a live graph that keeps up with edits;
- the real values each step held when your tests ran (`--values`, with `bun test`).

**Not yet:**
- CommonJS `require()` / `module.exports`: those files are analysed but not linked to each other.
- Method calls on untyped plain-JS objects are often left unresolved.
- A function that takes callbacks mixes up its callers: every callback it is ever given is reached from every call of it (those steps are `~inferred`). A call on a call's result (`make()(x)`) isn't followed.
- `.then` with a callback that isn't written inline (`p.then(handle)`), and chains (`p.then(a).then(b)`) past the first callback.
- `add` and `set` on something not known to be a Set or Map are a guess (`~inferred`), and so is any element read through a computed key (`obj[k]` could be any property).
- `.length` and `.size` carry nothing, so a number computed from them (`end = s.length + 1`) isn't traced back to `s`.
- Classes declared inside a function, and values that alias each other through a parameter (`fill(p)` writing into `p`).
- In a monorepo, a package that only points at its build output (`dist/`) isn't linked to its source, and `paths` aliases are read from the project's root tsconfig only, not from each package's own.
- JSX: a component from a package (`<Button>` from a UI library) is treated like any call into a package, so its props go where the element goes. A `ref` passed to a `forwardRef` component doesn't reach the function's `ref` parameter. A project's own `jsxFactory` setting isn't read.
- A package function that takes a function but doesn't return a wrapper of it (`createMcpHandler(setup)`) is guessed wrong; those steps are `~inferred`, so `--strict` leaves them out.

**Next:**
- real values from other test runners (Node, Vitest, Jest).

See [`NOTES.md`](src/mds/NOTES.md) for every known gap.

## Internals

See [ARCHITECTURE.md](./src/mds/ARCHITECTURE.md) for the project-level architecture, and [`src/scripts/README.md`](src/scripts/README.md) for a code-level tour of the engine.

## License

MIT
