// Compares proven edges between two graph files: bun bench/diff-graphs.ts old.json new.json [n]
const [oldPath, newPath, n = "10"] = process.argv.slice(2);
const load = async (f: string) => {
  const g = JSON.parse(await Bun.file(f).text());
  const nodes = new Map(g.nodes.map((x: any) => [x.id, x]));
  const fmt = (id: string) => {
    const x: any = nodes.get(id);
    return x ? `${x.name.replace(/^#/, "")}[${x.kind === "field" || x.kind === "function" ? "fn|field" : x.kind}](${x.file.replace(g.root + "/", "")}:${x.line})` : id;
  };
  const proven = new Set<string>(g.edges.filter((e: any) => !e.inferred).map((e: any) => `${fmt(e.source)} -> ${fmt(e.target)}`));
  return { proven, total: g.edges.length, inferred: g.edges.filter((e: any) => e.inferred).length };
};
const a = await load(oldPath!), b = await load(newPath!);
const removed = [...a.proven].filter((e) => !b.proven.has(e));
const added = [...b.proven].filter((e) => !a.proven.has(e));
console.log(`proven ${a.proven.size} -> ${b.proven.size} (removed ${removed.length}, added ${added.length}); inferred ${a.inferred} -> ${b.inferred}`);
for (const e of removed.slice(0, +n)) console.log("  - " + e);
for (const e of added.slice(0, +n)) console.log("  + " + e);
