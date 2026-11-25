/**
 * display.ts — values from a test run, made short enough to sit next to a
 * step: long paths cut to their last two parts, repeats dropped, as many as
 * fit on a line. Shared by the terminal layout and the page.
 */
import type { StepValues } from "./run";

/** A long absolute path in a sample, cut to its last two parts:
 *  `"/var/folders/8h/…/T/vena-test-1/m.ts"` → `"…/vena-test-1/m.ts"`. */
export function shortPaths(sample: string): string {
    return sample.replace(/"([^"\s]*\/[^"\s]*)"/g, (whole, path: string) => {
        if (path.includes("://")) return whole;
        const parts = path.split("/").filter(Boolean);
        return parts.length > 3 && path.length > 30 ? `"…/${parts.slice(-2).join("/")}"` : whole;
    });
}

/** Samples, as many as fit on a line, then how many more. */
export function sampleLine(values: StepValues, max = 90): string | undefined {
    if (values.kind === "never") return "never ran in tests";
    if (values.kind === "missed") return undefined;
    let text = "e.g. ";
    let shown = 0;
    const distinct = shortSamples(values.samples);
    for (const sample of distinct) {
        const next = (shown ? ", " : "") + sample;
        if (shown > 0 && text.length + next.length > max) break;
        text += shown === 0 && sample.length > max - 5 ? `${sample.slice(0, max - 6)}…` : next;
        shown++;
    }
    const rest = distinct.length - shown;
    if (rest > 0) text += ` +${rest} more`;
    return text;
}

/** The samples worth showing on a card: shortened, without repeats. */
export function shortSamples(samples: string[]): string[] {
    return [...new Set(samples.map(shortPaths))];
}
