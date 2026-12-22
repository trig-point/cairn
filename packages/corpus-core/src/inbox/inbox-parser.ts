import {extractH1, isPreTicketStatus, isValidSlug, parseTopic, type PreTicketStatus} from "@cairn/core";
import {isAgentProfilePath} from "./agent-profile-path.ts";
import {isKnowledgePath} from "./knowledge-path.ts";

/*
 * Pure parsing for the C27.0b Inbox review view. The MCP server (C27.0) stages
 * agent writes under `<aidbRoot>/_inbox/`, mirroring the live tree: a file at
 * `_inbox/_global/personal/proj/foo.md` promotes to `_global/personal/proj/foo.md`
 * (strip the `_inbox/` prefix). These helpers derive that promotion target and
 * surface the provenance the MCP stamped, with no Tauri/IO dependency so they
 * unit-test directly.
 */

export interface InboxEntry {
	/** Absolute path of the staged file under `_inbox/`. */
	path: string;
	/** AIDB-relative path it promotes to (the `_inbox/`-stripped path). */
	promotesTo: string;
	/** H1 or, failing that, the basename: for the list label. */
	title: string;
	/** `source:` provenance the MCP stamped (e.g. `mcp:claude-desktop`), if present. */
	source: string | null;
	/** `staged_at:` ISO instant the MCP stamped, if present. */
	stagedAt: string | null;
	/** C27.4 / CAI-302: `create` (a new doc), `update` (a revision of an existing
	 *  live doc), or `create-topic` (a proposed new `_topics/<slug>.md` manifest).
	 *  Derived from the `inbox_op` marker; absent marker = create. */
	op: "create" | "update" | "create-topic";
	/** C27.4: for an update, the live-doc path being revised (== `promotesTo`);
	 *  null for a create. */
	updatesPath: string | null;
	/** C27.4: for an update, the sha256 of the live doc the edit derived from:
	 *  the promote-time stale-check base. Null for a create. */
	baseSha256: string | null;
	/** CAI-294: topic slugs the MCP writer proposed via the `inbox_topics`
	 *  control key. Tokens failing `isValidSlug` are dropped HERE: the staged
	 *  file is tamperable, so nothing non-canonical may reach the UI or (at
	 *  promote) a `_topics/` path. Existence against the live topic index is
	 *  checked separately at render + promote time. */
	proposedTopics: string[];
	/** CAI-296: the workflow status the MCP writer proposed via `inbox_status`.
	 *  Validated against the PreTicketStatus enum here: a tampered/unknown value
	 *  is dropped to null (same defensive posture as `proposedTopics`). */
	proposedStatus: PreTicketStatus | null;
	/** CAI-296: an explicit `inbox_status_clear` marker: the writer proposed
	 *  CLEARING the doc's status on promote (distinct from `proposedStatus:null`,
	 *  which just means no status proposal). */
	clearProposedStatus: boolean;
	mtimeMs: number;
}

/** Which path rules a staged path follows: Windows (either separator, case-insensitive) or POSIX. */
export type PathFlavor = "win32" | "posix";

export function isInboxPath(absPath: string, root: string, flavor: PathFlavor = flavorOf(absPath, root)): boolean {
	return absPath.toLowerCase().endsWith(".md") && promotesToPath(absPath, root, flavor) !== null;
}

/**
 * The one conversion from a raw staged path to its inbox id, shared by the desktop parser and the
 * publisher (CAI-2092). The raw path is never normalized first, so a `.` or `..` segment refuses rather
 * than vanishing. Under Windows rules the root compares case-insensitively, as NTFS does; under POSIX
 * rules it compares exactly.
 */
export function promotesToPath(absPath: string, root: string, flavor: PathFlavor = flavorOf(absPath, root)): string | null {
	const windowsPath = flavor === "win32";
	const normalizedPath = normalizeSeparators(absPath, windowsPath);
	const prefix = `${inboxDirFor(root, windowsPath)}/`;
	const pathPrefix = normalizedPath.slice(0, prefix.length);
	const underInbox = windowsPath ? pathPrefix.toLowerCase() === prefix.toLowerCase() : pathPrefix === prefix;
	return underInbox ? containedInboxId(normalizedPath.slice(prefix.length)) : null;
}

function flavorOf(absPath: string, root: string): PathFlavor {
	return isWindowsPath(absPath) || isWindowsPath(root) ? "win32" : "posix";
}

function inboxDirFor(root: string, windowsPath: boolean): string {
	return `${normalizeSeparators(root, windowsPath).replace(/\/+$/u, "")}/_inbox`;
}

// Safe on any host: canonical segments, no colon (NTFS writes `notes:v2.md` as a hidden stream on
// `notes`), and resolving the segments under the inbox stays inside it under both resolvers (CAI-2092).
function containedInboxId(inboxId: string): string | null {
	if (isAgentProfilePath(inboxId) || isKnowledgePath(inboxId)) return null;
	const segments = inboxId.split("/");
	const canonical = segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
	const noStreamSyntax = segments.every((segment) => !segment.includes(":"));
	const contained = staysUnderInbox(segments, "win32") && staysUnderInbox(segments, "posix");
	return canonical && noStreamSyntax && contained ? inboxId : null;
}

// Whether each segment, resolved in turn below the inbox root, keeps the result there: a drive, root or
// UNC prefix restarts Windows resolution elsewhere, and a `..` past the root climbs out of it.
function staysUnderInbox(segments: readonly string[], flavor: "win32" | "posix"): boolean {
	let depth = 0;
	for (const segment of segments) {
		const restartsElsewhere = flavor === "win32" ? /^(?:[A-Za-z]:|[\\/])/u.test(segment) : segment.startsWith("/");
		if (restartsElsewhere) return false;
		for (const part of segment.split(flavor === "win32" ? /[\\/]/u : "/")) {
			if (part === "" || part === ".") continue;
			depth += part === ".." ? -1 : 1;
			if (depth < 0) return false;
		}
	}
	return depth > 0;
}

function isWindowsPath(path: string): boolean {
	return /^[A-Za-z]:[\\/]/u.test(path) || /^\\\\/u.test(path) || /^\/\//u.test(path);
}

function normalizeSeparators(path: string, windowsPath: boolean): string {
	return windowsPath ? path.replace(/\\/gu, "/") : path;
}

interface InboxProvenance {
	source: string | null;
	stagedAt: string | null;
	inboxOp: string | null;
	updatesPath: string | null;
	baseSha256: string | null;
	inboxTopics: string | null;
	inboxStatus: string | null;
	inboxStatusClear: string | null;
}

/** Read the MCP provenance + (C27.4) update-control markers from a leading
 *  `---` frontmatter block, if any. Intentionally minimal (top-level scalar
 *  keys only): the MCP writes a flat, predictable block. */
function readProvenance(content: string): InboxProvenance {
	const prov: InboxProvenance = {source: null, stagedAt: null, inboxOp: null, updatesPath: null, baseSha256: null, inboxTopics: null, inboxStatus: null, inboxStatusClear: null};
	if (!content.startsWith("---\n")) return prov;
	const rest = content.slice(4);
	const closeIdx = rest.indexOf("\n---");
	if (closeIdx === -1) return prov;
	for (const line of rest.slice(0, closeIdx).split("\n")) {
		const sep = line.indexOf(":");
		if (sep === -1) continue;
		const key = line.slice(0, sep).trim();
		const value = line.slice(sep + 1).trim() || null;
		if (key === "source") prov.source = value;
		else if (key === "staged_at") prov.stagedAt = value;
		else if (key === "inbox_op") prov.inboxOp = value;
		else if (key === "updates_path") prov.updatesPath = value;
		else if (key === "base_sha256") prov.baseSha256 = value;
		else if (key === "inbox_topics") prov.inboxTopics = value;
		else if (key === "inbox_status") prov.inboxStatus = value;
		else if (key === "inbox_status_clear") prov.inboxStatusClear = value;
	}
	return prov;
}

/** Split the comma-separated `inbox_topics` scalar into canonical slugs,
 *  dropping anything `isValidSlug` rejects (see `InboxEntry.proposedTopics`). */
function parseProposedTopics(inboxTopics: string | null): string[] {
	if (!inboxTopics) return [];
	return inboxTopics
		.split(",")
		.map((token) => token.trim())
		.filter((token) => isValidSlug(token));
}

/** Validate the `inbox_status` scalar against the PreTicketStatus enum; an
 *  unknown/tampered value drops to null (see `InboxEntry.proposedStatus`). */
function parseProposedStatus(inboxStatus: string | null): PreTicketStatus | null {
	return inboxStatus && isPreTicketStatus(inboxStatus) ? inboxStatus : null;
}

export function parseInboxEntry(
	absPath: string,
	content: string,
	mtimeMs: number,
	root: string,
	relativePath: string | null = promotesToPath(absPath, root),
): InboxEntry | null {
	if (relativePath === null) return null;
	const windowsPath = isWindowsPath(absPath) || isWindowsPath(root);
	const promotionId = normalizeSeparators(relativePath, windowsPath);
	if (containedInboxId(promotionId) === null) return null;
	const fileBasename = promotionId.split("/").pop() ?? promotionId;
	const {source, stagedAt, inboxOp, updatesPath, baseSha256, inboxTopics, inboxStatus, inboxStatusClear} =
		readProvenance(content);
	const op = inboxOp === "update" ? "update" : inboxOp === "create-topic" ? "create-topic" : "create";
	// CAI-302: a create-topic manifest has no H1: label it by its topic title.
	const topicTitle = op === "create-topic" ? (parseTopic(promotionId, content, mtimeMs)?.title ?? null) : null;
	return {
		path: absPath,
		promotesTo: promotionId,
		title: topicTitle ?? extractH1(content) ?? fileBasename,
		source,
		stagedAt,
		op,
		// Only meaningful for updates; for a create these stay null even if a
		// stray marker appeared (op gates their use downstream).
		updatesPath: op === "update" ? normalizeSeparators(updatesPath ?? promotionId, windowsPath) : null,
		baseSha256: op === "update" ? baseSha256 : null,
		// A topic manifest has no topics or status of its own, so a create-topic entry proposes none,
		// the same way op gates updatesPath and baseSha256 above.
		proposedTopics: op === "create-topic" ? [] : parseProposedTopics(inboxTopics),
		proposedStatus: op === "create-topic" ? null : parseProposedStatus(inboxStatus),
		clearProposedStatus: op !== "create-topic" && inboxStatusClear === "true",
		mtimeMs,
	};
}
