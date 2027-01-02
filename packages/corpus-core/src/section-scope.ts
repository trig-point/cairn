import {createHash} from "node:crypto";
import {isCorpusSectionPrefix} from "@cairn/contract/config";
import {INBOX_DIRECTORY_NAME} from "./aidb-root.ts";
import {isCorpusIgnoredDirectory, TOPICS_DIR} from "./corpus.ts";
import {ReadError} from "./errors.ts";
import {KNOWLEDGE_DIRECTORY} from "./inbox/knowledge-path.ts";
import {sanitizeReadPath} from "./read-path.ts";

const RESERVED_ROOTS = [INBOX_DIRECTORY_NAME, TOPICS_DIR, KNOWLEDGE_DIRECTORY, "_agent-profiles"];
const fold = (path: string) => path.normalize("NFC").toLowerCase().replaceAll("\u03c2", "\u03c3").replace(/[ .]+(?=\/|$)/gu, "");
const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

export interface CorpusSectionDefinition {
	readonly canonicalNodeId: string;
	readonly allowedPrefixes: readonly string[];
	readonly includedPaths?: readonly string[];
	readonly excludedPrefixes?: readonly string[];
}

type GrantedScope = {readonly kind: "allowed"; readonly protectedPrefixes: readonly string[]}
	& Required<CorpusSectionDefinition>;
export type CorpusSectionScope = {readonly kind: "denied"} | GrantedScope;

function normalizeRules(rules: readonly string[], mode: "deny" | "prefix" | "file"): readonly string[] | null {
	if (!Array.isArray(rules)) return null;
	const normalized = new Set<string>();
	for (const rule of rules) {
		if (typeof rule !== "string") return null;
		const path = rule.replace(mode === "file" ? /^\.\//gu : /^\.\/|\/+$/gu, "").normalize("NFC");
		if (mode === "file" ? safeMarkdownPath(path) !== path
			: !isCorpusSectionPrefix(path)) return null;
		normalized.add(mode === "deny" ? fold(path) : path);
	}
	return Object.freeze([...normalized].sort());
}

export function normalizeSectionScope(
	definition: CorpusSectionDefinition | undefined, protectedPrefixes: readonly string[] | undefined, canonicalNodeId: string,
): CorpusSectionScope {
	if (!canonicalNodeId || definition?.canonicalNodeId !== canonicalNodeId || protectedPrefixes === undefined) return {kind: "denied"};
	const protectedPaths = normalizeRules(protectedPrefixes, "deny");
	const excluded = normalizeRules(definition.excludedPrefixes ?? [], "deny");
	const allowed = normalizeRules(definition.allowedPrefixes, "prefix");
	const included = normalizeRules(definition.includedPaths ?? [], "file");
	if (!protectedPaths || !excluded || !allowed || !included || allowed.length + included.length === 0) return {kind: "denied"};
	return Object.freeze({kind: "allowed", canonicalNodeId, protectedPrefixes: protectedPaths,
		excludedPrefixes: excluded, allowedPrefixes: allowed, includedPaths: included});
}

export function normalizeTopicSectionScope(
	paths: readonly string[], protectedPrefixes: readonly string[] | undefined, canonicalNodeId: string, pathPrefix?: string,
): CorpusSectionScope {
	const prefix = pathPrefix?.normalize("NFC").replace(/^\.\/|\/+$/gu, "");
	const includedPaths = paths.flatMap((path) => {
		const clean = safeMarkdownPath(path);
		return typeof clean === "string" && (!prefix || under(clean, prefix)) ? [clean] : [];
	});
	return normalizeSectionScope({canonicalNodeId, allowedPrefixes: [], includedPaths}, protectedPrefixes ?? [], canonicalNodeId);
}

export function computeScopeFingerprint(scope: CorpusSectionScope): string {
	const rules = scope.kind === "denied" ? [scope.kind] : [scope.kind, scope.canonicalNodeId, RESERVED_ROOTS,
		scope.protectedPrefixes, scope.excludedPrefixes, scope.allowedPrefixes, scope.includedPaths];
	return createHash("sha256").update(JSON.stringify(rules)).digest("hex");
}

function isDenied(scope: GrantedScope, path: string, directories: string[]): boolean {
	return directories.some(isCorpusIgnoredDirectory)
		|| [RESERVED_ROOTS, scope.protectedPrefixes, scope.excludedPrefixes]
			.some((prefixes) => prefixes.some((prefix) => under(fold(path), prefix)));
}

export function safeMarkdownPath(path: string): string | ReadError {
	try {
		const clean = typeof path === "string" ? path.replace(/^\.\/+/, "").normalize("NFC") : "";
		if (/[.\s]\//u.test(clean)) return new ReadError("INVALID_PATH", "Use the canonical document path");
		sanitizeReadPath(clean.replace(/[\p{L}\p{M}\p{N}]/gu, (part) => part.length === 1 && /[!-~]/u.test(part) ? part : "x"), false);
		return clean;
	} catch (error) {
		if (error instanceof ReadError) return error;
		throw error;
	}
}

export function isPathInSectionScope(scope: CorpusSectionScope, path: string): boolean {
	const clean = safeMarkdownPath(path);
	return typeof clean === "string" && sectionAllowsFile(scope, clean);
}

export function sectionMayContainDocs(scope: CorpusSectionScope, path: string): boolean {
	path = path.normalize("NFC");
	return scope.kind === "allowed" && (path === "" || (!isDenied(scope, path, path.split("/")) && (
		scope.allowedPrefixes.some((prefix) => under(path, prefix) || under(prefix, path))
		|| scope.includedPaths.some((included) => included.startsWith(`${path}/`))
	)));
}

export function sectionAllowsFile(scope: CorpusSectionScope, path: string): boolean {
	path = path.normalize("NFC");
	return scope.kind === "allowed" && !isDenied(scope, path, path.split("/").slice(0, -1))
		&& (scope.includedPaths.includes(path) || scope.allowedPrefixes.some((prefix) => under(path, prefix)));
}
