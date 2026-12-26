/** Property paths, shared by the walk (shapes.ts) and plain-object writes (classes.ts). */

/**
 * The keys of nested object literals as one path (`top.mid`), when there is
 * more than one. A computed key ends what is known: `top.*` says the value is
 * somewhere under `.top`.
 */
export function pathOfKeys(keys: readonly (string | undefined)[]): string | undefined {
    if (keys.length < 2 || keys[0] === undefined) return undefined;
    const known: string[] = [];
    for (const key of keys) {
        if (key === undefined) return [...known, "*"].join(".");
        known.push(key);
    }
    return known.join(".");
}
