/** Shared path helpers for relative AIDB doc paths (CAI-244). */

/**
 * The parent directory of a relative path, or `""` for a top-level file.
 * `"a/b/c.md" → "a/b"`, `"c.md" → ""`. Extracted from the duplicate `folderOf`
 * that lived in doc-reader / doc-detail-content / doc-row / classifier.
 */
export function folderOf(path: string): string {
	const idx = path.lastIndexOf("/");
	return idx <= 0 ? "" : path.slice(0, idx);
}
