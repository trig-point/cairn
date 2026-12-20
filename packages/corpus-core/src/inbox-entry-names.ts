/*
 * The inbox's entry rule, shared by the publisher's walk and the backup walk so the two can never
 * disagree about what a staged entry is: a regular file whose name ends `.md`, found under
 * directories whose names do not start with a dot.
 */

export function isStagedEntryFileName(name: string): boolean {
	return name.toLowerCase().endsWith(".md");
}

export function isWalkedDirectoryName(name: string): boolean {
	return !name.startsWith(".");
}

/** Writers publish through `.<16 hex>.tmp` beside the destination and one rename (stage.ts, inbox-publisher.ts). */
export function isWriterTemporaryFileName(name: string): boolean {
	return /^\.[0-9a-f]{16}\.tmp$/u.test(name);
}
