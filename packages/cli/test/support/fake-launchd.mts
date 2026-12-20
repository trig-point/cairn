/** A launchd listing with no jobs, for contexts whose platform never lists them (CAI-3172). */
export const NO_LAUNCHD_JOBS = (): Promise<readonly string[]> => Promise.resolve([]);
