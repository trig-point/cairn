/*
 * The frontmatter fields design D6 indexes in `fts_text`'s `meta` column: `kind`, `tags`, `topics`
 * and `status`. Every other field (provenance such as `source`, `trust` and `staged_at`, staging
 * controls, verification records) is never read, so it cannot reach the index.
 */
import {splitFrontmatter} from "@cairn/core";
import {parseDocument} from "yaml";

import type {KeywordDocumentFields} from "./search-keyword.ts";

/** Bump with any change to which frontmatter fields `keywordDocumentFields` reads or how. */
export const KEYWORD_FRONTMATTER_POLICY_VERSION = "d6-fields/1";

export interface FrontmatterFieldsResult {
	fields: KeywordDocumentFields;
	/** Set when the frontmatter is present but not a readable YAML mapping; the fields are then empty. */
	error: string | null;
}

const EMPTY_FIELDS: KeywordDocumentFields = {kind: null, tags: [], topics: [], status: null};

/**
 * Read D6's four frontmatter fields from a raw document. Scalars become strings and a scalar where a
 * list belongs becomes a one-item list; anything else in the frontmatter is never read.
 */
export function keywordDocumentFields(content: string): FrontmatterFieldsResult {
	const withoutMark = content.startsWith("\uFEFF") ? content.slice(1) : content;
	const {frontmatter} = splitFrontmatter(withoutMark);
	if (frontmatter === null) return {fields: EMPTY_FIELDS, error: null};
	const document = parseDocument(frontmatter);
	if (document.errors.length > 0) return {fields: EMPTY_FIELDS, error: document.errors[0]?.message ?? "invalid YAML"};
	const value: unknown = document.toJS();
	if (value === null || value === undefined) return {fields: EMPTY_FIELDS, error: null};
	if (typeof value !== "object" || Array.isArray(value)) return {fields: EMPTY_FIELDS, error: "frontmatter is not a mapping"};
	const map = value as Record<string, unknown>;
	return {
		fields: {kind: scalarText(map.kind), tags: listText(map.tags), topics: listText(map.topics), status: scalarText(map.status)},
		error: null,
	};
}

function scalarText(value: unknown): string | null {
	if (typeof value === "string") return value.trim() === "" ? null : value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (value instanceof Date) return value.toISOString();
	return null;
}

function listText(value: unknown): string[] {
	const items = Array.isArray(value) ? value : [value];
	return items.map(scalarText).filter((item): item is string => item !== null);
}
