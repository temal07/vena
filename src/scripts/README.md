# `src/scripts/` — the vena analysis engine

This folder is the whole of vena's static-analysis core: parse
TypeScript/JavaScript source into an AST, walk it once to find every
declaration and every reference to it, link references across files, and
trace which declarations feed data into which other declarations. The
result is a dependency graph written to `graph.json` and queried with
`vena-trace` ([`query/`](./query/)).

If you're new to this codebase, read the files in this order:

| Order | File | What it is |
| --- | --- | --- |
| 1 | [`types.ts`](./types.ts) | The data model (`Binding`, `Use`, `Scope`, `Results`). Read this first — everything else is built on it. |
| 2 | [`engine/`](./engine/) | The AST walker. One file in, one `Results` out. This is where the actual analysis happens. `collect.ts` (entry point), `walk.ts` (the walk: one check per node type, in order), `nodes/` (one handler per node type: declarations, modules, control, functions, classes, expressions, typescript), `state.ts` (what it remembers per file), `scope.ts`, `uses.ts`, `params.ts`, `classes.ts`, `shapes.ts`, `conditions.ts`, `calls.ts`, `trace-hook.ts`. |
| 3 | [`analyse/`](./analyse/) | The project-wide pipeline: walk every file, link imports across files, flatten to nodes, turn `feeds` into edges. A directory path in, a `Graph` out — no I/O beyond reading source. `index.ts` (`analyse()` itself), `files.ts` (which files count), `config.ts` (tsconfig path aliases), `imports.ts` (linking imports, following re-exports). |
| — | [`values/`](./values/) | `vena-trace --values`: `run.ts` picks the steps to watch and runs the tests, `instrument.ts` puts probes at those steps (in memory, as files load), `preload.ts` records what goes by during `bun test`, `preview.ts` and `display.ts` make values short. |
| 4 | [`flow.ts`](./flow.ts) | The `vena` CLI — analyses the working directory with `analyse()` and writes `graph.json`. |
| 5 | [`query/`](./query/) | The `vena-trace` CLI — reads `graph.json` and traces a value forward or backward. `graph.ts` (shapes and index), `address.ts` (targets), `traverse.ts` (the walk), `conditions.ts`, `plain.ts` (agent layout), `view.ts` (what a person is shown), `pretty.ts` (that, in the terminal), `html.ts` (that, as a flow diagram in the browser), `cli.ts` (flags and `main`). |
| 6 | [`mcp/`](./mcp/) | `vena-mcp` — `vena-trace` as two MCP tools, on a graph file or, with `--live`, on the folder's live graph. |
| 7 | [`live/`](./live/) | The live graph. `project.ts` keeps each file's records and, before every answer, reads again only what changed on disk and links the project again; its rule is that the result equals a fresh build, byte for byte. `server.ts` is the one process per folder that holds it, `client.ts` starts and asks it, `address.ts` says where it listens. |
| — | [`tree.ts`](./tree.ts) | Dev utility: dumps the raw parser AST for a fixture file. Useful when adding a new node-type case to `engine/`. |
| — | [`trace.ts`](./trace.ts) | Dev utility: prints what `engine/` *did* while walking a snippet — every name declared, every name resolved, every scope opened and closed. Reach for it when the engine's behaviour stops matching your mental model. |
| — | [`debug.ts`](./debug.ts) | Dev utility: runs `analyse()` against `src/tests` and dumps the graph as JSON, no CLI. For quick inspection while iterating on `engine/`. |

## Mental model

```
                 ┌────────────────────────┐
 file.ts  ──────►│ typescript-estree parse │──────► AST (TSESTree.Node)
                 └────────────────────────┘
                              │
                              ▼
                 ┌────────────────────────┐
                 │  engine.collectVariables │  (one call per file)
                 └────────────────────────┘
                              │
                              ▼
                     Results { declarations: Binding[] }
                              │
            (analyse/, across every file in the project)
                              │
        ┌─────────────────────┼─────────────────────────┐
        ▼                     ▼                          ▼
  resolve imports      flatten to graph.nodes     turn Use.feeds into
  onto real decls      (skip imports/uses)         graph.edges
        │                     │                          │
        └─────────────────────┴─────────────────────────┘
                              │
                              ▼
                  { root, nodes, edges }  ──written to graph.json──►  vena-trace
```

### The data model, in one paragraph

A **`Binding`** is a declaration site — a function, variable, param, class,
type, import, or catch param — identified uniquely by `{file, start}`
(`start` being its byte offset). Every `Binding` carries a `uses: Use[]`
array: every place in the code that *references* that declaration. A
**`Use`** may additionally carry a `feeds` pointer, naming the `{file,
start}` of another declaration that the value flows into — e.g. in
`const a = foo()`, the use of `foo` feeds `a`.

### The two things `engine/` is doing at once

1. **Scope-correct name resolution.** A stack of `Scope`s (global →
   function → block, pushed/popped as the walk enters/exits them) means
   `Identifier` references resolve to the right declaration even when
   names shadow each other across nested scopes.
2. **Data-flow tracking ("feeds").** A module-level `currentFeedTarget`
   marks "whatever gets used next flows into *this* declaration." It's set
   before walking a variable's initializer, and before walking each call
   argument (pointed at the matching declared parameter — see
   `Binding.params`), then restored afterwards. This save/restore
   discipline is what keeps nested initializers (`const a = () => { const
   b = x }`) from misattributing `x`'s flow to `a` instead of `b`.

See the doc comments in [`engine/`](./engine/) for the full
per-node-type walkthrough, and [`NOTES.md`](../mds/NOTES.md) for
current status and known limitations (intraprocedural-only flow,
destructuring-target heuristics, JS-only cross-file linking gap, etc).

## Running things

```bash
# Analyze the current directory and write graph.json
bun run src/scripts/flow.ts

# or, once linked as a bin (see package.json's "bin" field):
vena

# Dump the raw AST for src/tests/example.ts (for engine.ts development)
bun run src/scripts/tree.ts

# Watch the engine walk a snippet, step by step
bun run src/scripts/trace.ts 'const a = b; const b = 2;'

# Run the parse+link pipeline against src/tests without the CLI
bun run src/scripts/debug.ts
```

## Extending the engine

Adding support for a new syntax form generally means adding one more
`if (node.type === "...")` handler in `engine/nodes/` and a check for it in `walkNode` (`engine/walk.ts`). Two
things to get right:

- **Declare vs. resolve.** If the branch introduces a new binding, push it
  onto `stack[stack.length - 1]!.declarations` (or, for the few node types
  that bypass the scope stack today — `CatchClause`, `ClassDeclaration`,
  `MethodDefinition`, the `TS*Declaration`s — straight onto
  `results.declarations`; see the note in `engine/` about that
  asymmetry).
- **Early return vs. fall-through.** If your branch manually recurses into
  some of the node's children (like `VariableDeclarator` and
  `CallExpression` do, to manage `currentFeedTarget` around specific
  children), `return` at the end so the generic fallback doesn't walk them
  a second time. If it only needs to register something and the node's
  children should still be visited normally, don't return — let control
  fall through to the generic `Object.values(node)` recursion at the
  bottom.

Use `tree.ts` to inspect the exact AST shape TSESTree produces for the
construct you're adding before writing the branch.
