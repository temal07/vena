/**
 * Collect garbage now. Bun hands memory back to the system reluctantly, so a
 * stage's leftovers raise the floor for every stage after it: on a large repo
 * that, not what the graph holds, is most of the peak. Called between stages,
 * and every so many function-value traces, whose steps are thrown away as soon
 * as they are read.
 */
export function collectGarbage(): void {
    Bun.gc(true);
}

/**
 * Function-value traces between collections. On Outline, 400 kept the peak at
 * 1.5 GB (2.1 GB with none) for 4% more build time; 100 was no lower and 20%
 * slower. Collecting while parsing made no difference, so it isn't done.
 */
export const TRACES_PER_COLLECTION = 400;
