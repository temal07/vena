/**
 * preview.ts — any runtime value as one short line of text, the way a person
 * would want to see it next to a step of a trace: `"src/a.ts"`, `[1, 2, 3]`,
 * `User { id: 7, name: "Ada", … +4 }`.
 *
 * It runs inside the user's tests, on whatever their code produced, so it can
 * never throw and never take long: depth, item counts and length are capped,
 * cycles are caught, and a getter that throws reads as `[unreadable]`.
 */

const MAX_DEPTH = 2;
const MAX_ITEMS = 5;
const MAX_STRING = 80;
const MAX_TOTAL = 160;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The name of a value's class, when it isn't a plain object. */
function className(value: object): string | undefined {
    const proto = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) return undefined;
    const name = proto?.constructor?.name;
    return typeof name === "string" && name !== "Object" ? name : undefined;
}

function show(value: unknown, depth: number, seen: WeakSet<object>): string {
    switch (typeof value) {
        // A long path keeps its end, where the file name is.
        case "string": return JSON.stringify(value.length > MAX_STRING && /^(\/|~\/|\.{1,2}\/|[A-Za-z]:\\)/.test(value)
            ? `…${value.slice(-(MAX_STRING - 1))}`
            : clip(value, MAX_STRING));
        case "number": case "boolean": case "undefined": return String(value);
        case "bigint": return `${value}n`;
        case "symbol": return value.toString();
        case "function": return `function ${value.name || "(anonymous)"}()`;
    }
    if (value === null) return "null";
    const object = value as object;
    if (seen.has(object)) return "[circular]";
    if (object instanceof Date) return Number.isNaN(object.getTime()) ? "Invalid Date" : `Date(${object.toISOString()})`;
    if (object instanceof RegExp) return String(object);
    if (object instanceof Error) return `${object.name}: ${clip(object.message, MAX_STRING)}`;
    if (object instanceof Promise) return "Promise";
    if (ArrayBuffer.isView(object)) return `${className(object) ?? "TypedArray"}(${(object as ArrayBufferView).byteLength} bytes)`;
    if (object instanceof ArrayBuffer) return `ArrayBuffer(${object.byteLength} bytes)`;

    seen.add(object);
    try {
        const more = (n: number) => (n > 0 ? `, … +${n}` : "");
        if (Array.isArray(object)) {
            if (depth >= MAX_DEPTH) return object.length === 0 ? "[]" : `[…${object.length}]`;
            const items = object.slice(0, MAX_ITEMS).map((item) => show(item, depth + 1, seen));
            return `[${items.join(", ")}${more(object.length - MAX_ITEMS)}]`;
        }
        if (object instanceof Map) {
            if (depth >= MAX_DEPTH) return `Map(${object.size})`;
            const items = [...object].slice(0, 3).map(([k, v]) => `${show(k, depth + 1, seen)} => ${show(v, depth + 1, seen)}`);
            return `Map(${object.size}) {${items.join(", ")}${more(object.size - 3)}}`;
        }
        if (object instanceof Set) {
            if (depth >= MAX_DEPTH) return `Set(${object.size})`;
            const items = [...object].slice(0, MAX_ITEMS).map((v) => show(v, depth + 1, seen));
            return `Set(${object.size}) {${items.join(", ")}${more(object.size - MAX_ITEMS)}}`;
        }
        const name = className(object);
        const keys = Object.keys(object);
        if (depth >= MAX_DEPTH) return keys.length === 0 ? `${name ? `${name} ` : ""}{}` : `${name ? `${name} ` : ""}{…}`;
        const fields = keys.slice(0, MAX_ITEMS).map((key) => {
            let shown: string;
            try { shown = show((object as Record<string, unknown>)[key], depth + 1, seen); } catch { shown = "[unreadable]"; }
            const label = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
            return `${label}: ${shown}`;
        });
        const body = fields.length ? `{ ${fields.join(", ")}${more(keys.length - MAX_ITEMS)} }` : "{}";
        return name ? `${name} ${body}` : body;
    } finally {
        seen.delete(object);
    }
}

export function preview(value: unknown): string {
    try {
        return clip(show(value, 0, new WeakSet()), MAX_TOTAL);
    } catch {
        return "[unreadable]";
    }
}
