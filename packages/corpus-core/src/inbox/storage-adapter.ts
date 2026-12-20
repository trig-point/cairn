export interface StorageAdapter {
	readText(path: string): Promise<string | null>;
	writeText(path: string, content: string): Promise<void>;
	/** Atomically create a NEW file (O_EXCL). Rejects if the path already exists,
	 *  and the rejection's `.message` MUST contain "exists" so callers can map it
	 *  to a collision. Use when overwriting an existing file would be data loss
	 *  (e.g. promoting a staged doc into the live tree). */
	writeTextNew(path: string, content: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	list(dir: string, extension?: string): Promise<string[]>;
	/** Delete a file. No-op if it doesn't exist. */
	remove(path: string): Promise<void>;
}
