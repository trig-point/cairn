import {createHash} from "node:crypto";
import {INBOX_DIRECTORY_NAME} from "./aidb-root.ts";
import {ReadError} from "./errors.ts";
import {KNOWLEDGE_DIRECTORY} from "./inbox/knowledge-path.ts";
import {sanitizeReadPath} from "./read-path.ts";

const RESERVED_ROOTS = [INBOX_DIRECTORY_NAME, "_topics", KNOWLEDGE_DIRECTORY, "_agent-profiles"];
const PATH_SEGMENT = /^[a-z0-9_][a-z0-9._-]*$/u;

export interface CorpusSectionDefinition {
	readonly canonicalNodeId: string;
	readonly allowedPrefixes: readonly string[];
	readonly includedPaths?: readonly string[];
	readonly excludedPrefixes?: readonly string[];
}

export type CorpusSectionScope =
	| {readonly kind: "denied"}
	| {
		readonly kind: "allowed";
		readonly canonicalNodeId: string;
		readonly protectedPrefixes: readonly string[];
		readonly excludedPrefixes: readonly string[];
		readonly allowedPrefixes: readonly string[];
		readonly includedPaths: readonly string[];
	};

function normalizeRules(rules: readonly string[], exact = false): readonly string[] | null {
	if (!Array.isArray(rules)) return null;
	const normalized = new Set<string>();
	for (const rule of rules) {
		if (typeof rule !== "string") return null;
		const path = normalizePath(exact ? rule : rule.replace(/\/+$/u, ""));
		if (path === null || (exact && scopedMarkdownPath(path) instanceof ReadError)) return null;
		normalized.add(path);
	}
	return Object.freeze([...normalized].sort());
}

function normalizePath(path: string): string | null {
	const folded = path.replace(/^\.\//u, "").normalize("NFC").toLowerCase();
	return folded.split("/").every((segment) => PATH_SEGMENT.test(segment) && !segment.endsWith("."))
		? folded : null;
}

export function normalizeSectionScope(
	definition: CorpusSectionDefinition | undefined,
	protectedPrefixes: readonly string[] | undefined,
	canonicalNodeId: string,
): CorpusSectionScope {
	if (definition === undefined || !canonicalNodeId || definition.canonicalNodeId !== canonicalNodeId
		|| protectedPrefixes === undefined) return {kind: "denied"};
	const protectedPaths = normalizeRules(protectedPrefixes);
	const excludedPaths = normalizeRules(definition.excludedPrefixes === undefined ? [] : definition.excludedPrefixes);
	const allowedPaths = normalizeRules(definition.allowedPrefixes);
	const includedPaths = normalizeRules(definition.includedPaths === undefined ? [] : definition.includedPaths, true);
	if (!protectedPaths || !excludedPaths || !allowedPaths || !includedPaths
		|| (allowedPaths.length === 0 && includedPaths.length === 0)) return {kind: "denied"};
	return Object.freeze({
		kind: "allowed",
		canonicalNodeId,
		protectedPrefixes: protectedPaths,
		excludedPrefixes: excludedPaths,
		allowedPrefixes: allowedPaths,
		includedPaths,
	});
}

export function computeScopeFingerprint(scope: CorpusSectionScope): string {
	const rules = scope.kind === "denied" ? [scope.kind] : [
		scope.kind, scope.canonicalNodeId, RESERVED_ROOTS, scope.protectedPrefixes, scope.excludedPrefixes,
		scope.allowedPrefixes, scope.includedPaths,
	];
	return createHash("sha256").update(JSON.stringify(rules)).digest("hex");
}

function under(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

function isDenied(scope: Extract<CorpusSectionScope, {kind: "allowed"}>, path: string): boolean {
	return [RESERVED_ROOTS, scope.protectedPrefixes, scope.excludedPrefixes]
		.some((prefixes) => prefixes.some((prefix) => under(path, prefix)));
}

export function scopedMarkdownPath(path: string): string | ReadError {
	try {
		return sanitizeReadPath(path, false);
	} catch (error) {
		if (error instanceof ReadError) return error;
		throw error;
	}
}

export function isPathInSectionScope(scope: CorpusSectionScope, path: string): boolean {
	if (scope.kind === "denied") return false;
	const clean = scopedMarkdownPath(path);
	const folded = typeof clean === "string" ? normalizePath(clean) : null;
	return folded !== null && !isDenied(scope, folded)
		&& (scope.includedPaths.includes(folded) || scope.allowedPrefixes.some((prefix) => under(folded, prefix)));
}

export function sectionDirectoryMayContainDocs(scope: CorpusSectionScope, path: string): boolean {
	if (scope.kind === "denied") return false;
	if (path === "") return true;
	const folded = normalizePath(path);
	return folded !== null && !isDenied(scope, folded) && (
		scope.allowedPrefixes.some((prefix) => under(folded, prefix) || under(prefix, folded))
		|| scope.includedPaths.some((included) => included.startsWith(`${folded}/`))
	);
}
