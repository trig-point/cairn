/** Imports nothing: the start stores need these, and the judge's imports would tie them into a cycle. */
export type Worked = "yes" | "no" | "unread";
export type EarlierStart = Readonly<{ startId: string; attemptId: string | undefined; keys: readonly string[]; beforeMs: number }>;
