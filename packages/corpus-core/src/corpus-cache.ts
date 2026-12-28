import {lstat, readdir, stat} from "node:fs/promises";
import {join, relative, sep} from "node:path";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {isCorpusHtmlPath} from "./read-path.ts";

// Preserve the existing external-edit and snapshot-health freshness bound.
export const CORPUS_CHECK_INTERVAL_MS = 3_000;
const MAX_SCAN_RETRIES = 2;
const SKIP_DIRECTORIES = new Set([".obsidian", ".git", ".trash", "node_modules", "_inbox", "_topics"]);

async function fingerprint(root: string): Promise<string | null> {
	const records: string[] = [];
	async function walk(path: string, isRoot = false, topics = false): Promise<void> {
		const info = await (isRoot ? stat(path, {bigint: true}) : lstat(path, {bigint: true}));
		if (info.isSymbolicLink()) return;
		records.push(JSON.stringify([relative(root, path), ...[
			info.mode, info.size, info.mtimeNs, info.ctimeNs, info.dev, info.ino,
		].map((field) => field.toString())]));
		if (!info.isDirectory()) return;
		// A folder's entries are walked at once: one after another takes several times as long on Windows.
		await Promise.all((await readdir(path, {withFileTypes: true})).map(async (entry) => {
			if (isRoot && isKnowledgePath(entry.name)) return;
			if (entry.isSymbolicLink()) return;
			if (entry.isDirectory()) {
				const topicTree = topics || (isRoot && entry.name.toLowerCase() === "_topics");
				if (!entry.name.startsWith(".") && (topicTree || !SKIP_DIRECTORIES.has(entry.name))) {
					await walk(join(path, entry.name), false, topicTree);
				}
			} else if (entry.isFile() && (entry.name.toLowerCase().endsWith(".md")
				|| (!topics && isCorpusHtmlPath(relative(root, join(path, entry.name)).split(sep).join("/"))))) {
				await walk(join(path, entry.name));
			}
		}));
	}
	try {
		await walk(root, true);
		return records.sort().join("\n");
	} catch {
		// The parser reports coverage failures; an unreadable scan cannot validate a cached view.
		return null;
	}
}

export class CorpusCache<Value extends {coverageFailures: readonly {operation: string}[]}> {
	private value: Value | undefined;
	private signature: string | null = null;
	private checkedAt = Number.NEGATIVE_INFINITY;
	private changed = true;
	private revision = 0;
	private pending: Promise<Value> | undefined;
	private next: Promise<Value> | undefined;

	constructor(readonly root: string, private readonly build: () => Promise<Value>, readonly rootKey?: string) {}

	invalidate(): void {
		this.changed = true;
		this.signature = null;
		this.revision++;
	}

	/** Settles when the comparison running now ends, with the rebuild a change needs; not those waiting to follow. */
	async settled(): Promise<void> {
		await Promise.allSettled([this.pending]);
	}

	/** `forceFresh` compares the files now; the value is built again only when they differ. */
	read(now: number, forceFresh: boolean): Promise<Value> {
		if (this.pending) {
			if (!forceFresh) return this.pending;
			// A comparison that began before this call may have passed the changed file already.
			this.next ??= Promise.allSettled([this.pending]).then(() => {
				this.next = undefined;
				return this.read(now, true);
			});
			return this.next;
		}
		if (!forceFresh && this.value && !this.changed && now - this.checkedAt < CORPUS_CHECK_INTERVAL_MS) return Promise.resolve(this.value);
		this.pending = this.refresh(now).finally(() => { this.pending = undefined; });
		return this.pending;
	}

	private async refresh(now: number): Promise<Value> {
		for (let attempt = 0; ; attempt++) {
			const revision = this.revision;
			const before = await fingerprint(this.root);
			if (before !== null && this.value && before === this.signature && revision === this.revision) {
				this.checkedAt = now;
				this.changed = false;
				return this.value;
			}
			const value = await this.build();
			const after = await fingerprint(this.root);
			if (before === null || after === null) {
				this.invalidate();
				return value;
			}
			if (before === after && revision === this.revision) {
				this.value = value;
				this.signature = value.coverageFailures.some((failure) => failure.operation !== "parse") ? null : after;
				this.checkedAt = now;
				this.changed = false;
				return value;
			}
			if (attempt === MAX_SCAN_RETRIES) {
				this.invalidate();
				return value;
			}
		}
	}
}
