/**
 * How many cases a database-backed property test tries.
 *
 * Each case is a round of real SQL, so a hundred made one file take 25 s and
 * set the length of the whole suite. Locally the default is 20, enough to
 * catch a scoping mistake; CI sets BERRY_PROPERTY_RUNS=100 for the full sweep.
 */
export function propertyRuns(fallback = 20): number {
   const configured = Number(process.env.BERRY_PROPERTY_RUNS);
   return Number.isSafeInteger(configured) && configured > 0 ? configured : fallback;
}
