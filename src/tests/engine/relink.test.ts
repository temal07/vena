/**
 * Linking reads each file's records and never writes into them, so the same
 * records can be linked again: a live graph re-reads only the file that
 * changed and links the project again. Linking twice must give the same graph,
 * and linking frozen records must not throw.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rm } from "fs/promises";
import { join } from "path";
import { linkProject, readProject } from "../../scripts/analyse";
import { fixtureDir } from "./helpers";

// One of each thing linking adds: an import's uses moved onto the real
// declaration, a method reached through an imported class, a field written
// through an imported object, a conditional return, a data global, a function
// passed as a value, a package call, and a destructured parameter.
const files = {
    "store.ts": `
        export class Store {
            items: string[] = [];
            add(item: string) { this.items.push(item); return item; }
        }
        export const settings = { mode: "" };
        export function pick({ id, name }: { id: string; name: string }, fallback?: string) {
            if (!id) return fallback;
            return name;
        }
    `,
    "app.ts": `
        import { Store, settings, pick } from "./store";
        import { readFileSync } from "fs";
        const store = new Store();
        const raw = readFileSync(process.env.FILE ?? "x");
        store.add(String(raw));
        settings.mode = process.env.MODE ?? "dev";
        const run = (fn: (x: string) => string) => fn("go");
        const picked = run((x) => pick({ id: x, name: x }));
        export const out = picked;
    `,
};

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

async function records(fixture: Record<string, string>) {
    const dir = await fixtureDir(fixture);
    dirs.push(dir);
    return readProject(dir);
}

describe("linking the same records again", () => {
    test("gives the same graph", async () => {
        const read = await records(files);
        const first = JSON.stringify(linkProject(read).graph);
        const second = JSON.stringify(linkProject(read).graph);
        expect(second).toBe(first);
        // The fixture really exercises linking: edges cross the two files.
        expect(first).toContain("store.ts");
        expect(JSON.parse(first).edges.length).toBeGreaterThan(5);
    });

    test("never writes into the records (frozen, it still links)", async () => {
        const read = await records(files);
        const before = JSON.stringify(linkProject(read).graph);
        process.env.VENA_FREEZE = "1";
        try {
            expect(JSON.stringify(linkProject(read).graph)).toBe(before);
        } finally {
            delete process.env.VENA_FREEZE;
        }
    });

    test("on Vena's own source, too", async () => {
        const read = await readProject(join(import.meta.dir, "../../scripts"));
        const first = JSON.stringify(linkProject(read).graph);
        expect(JSON.stringify(linkProject(read).graph)).toBe(first);
    });
});
