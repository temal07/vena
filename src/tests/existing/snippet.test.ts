/**
 * Tool 2, step 2: the agent's planned code as steps on one piece of data,
 * in the same form the graph stores for the project's own code.
 */
import { expect, test } from 'bun:test';
import { snippetSteps } from '../../scripts/existing/snippet';

/** `via → name@line: chain → role detail`, `~` first when inferred. */
function steps(code: string, name: string): string[] {
    const result = snippetSteps(code, name);
    if (result.error !== undefined) return [`error: ${result.error}`];
    return result.steps.map((s) => {
        const chain = s.how.chain ? `${s.how.chain.join(" ")} → ` : "";
        const via = s.via.length > 0 ? `${s.via.join(" → ")}: ` : "";
        return `${s.inferred ? "~" : ""}${via}${s.name}@${s.line}: ${chain}${s.how.role}${s.how.detail ? ` ${s.how.detail}` : ""}`;
    });
}

test("a chain of calls on the data is its steps", () => {
    expect(steps(`email.trim().toLowerCase()`, "email")).toEqual([
        "email@1: .trim() .toLowerCase() → statement",
    ]);
});

test("backtest: Carbon's selection check is two steps on the same row", () => {
    expect(steps(`if (row.isSelected && !row.disabled) { selected.push(row.id); }`, "row")).toEqual([
        "row@1: .isSelected → checked &&",
        "row@1: .disabled → checked !",
        "row@1: .id → passed selected.push",
    ]);
});

test("a data global, and the variable the snippet stores it in", () => {
    expect(steps(`const admins = process.env.ADMIN_EMAILS?.split(",") ?? [];\nreturn admins.includes(email);`, "process")).toEqual([
        'process@1: .env .ADMIN_EMAILS .split(",") → defaulted ?? …',
        "admins: admins@2: .includes(email) → returned",
    ]);
});

test("steps after a call Vena can't see into are marked inferred", () => {
    expect(steps(`const res = await fetch(url);\nconst body = await res.json();`, "url")).toEqual([
        "url@1: passed fetch",
        "~res: res@2: .json() await → stored body",
    ]);
});

test("JSX and TypeScript syntax parse", () => {
    expect(steps(`<Badge label={user.name as string} />`, "user")).toEqual(["user@1: .name → rendered label"]);
});

test("fragments from inside an array or an object parse too", () => {
    expect(steps(`...colors.map((c) => c.name)`, "colors")).toEqual([
        "colors@1: .map(fn) → spread",
        // The callback's `c` is an item of colors (engine fix 1), so its step counts.
        "c: c@1: .name → returned",
    ]);
    expect(steps(`maxAge: day.ms * 7`, "day")).toEqual(["day@1: .ms → computed * 7"]);
});

test("code that doesn't parse, or never reads the data, is an error", () => {
    expect(steps(`email.trim(`, "email")[0]).toStartWith("error: The code doesn't parse");
    expect(steps(`foo(bar)`, "email")).toEqual(["error: The code never reads `email`."]);
});
