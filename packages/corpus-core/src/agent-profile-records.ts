import {createHash} from "node:crypto";
import {createTwoFilesPatch} from "diff";
import {z} from "zod";
import {scanForSecrets} from "./secret-scan.ts";

export const STATE_BYTES = 16 * 1024 * 1024;
const PROPOSAL_BYTES = 2 * 1024 * 1024;
const PROPOSAL_METADATA_BYTES = ',"origin":"host","nonce":""'.length + 36;
export const PROPOSAL_RECORD_BYTES = PROPOSAL_BYTES + PROPOSAL_METADATA_BYTES;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_LINE_LENGTH = 4096;
const MAX_FILES = 64;
const MAX_REVISIONS = 128;
const MAX_DIFF_EDIT_LENGTH = 2048;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const epochSchema = z.string().uuid();
const authorSchema = z.string().min(1).max(128);
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const textPath = /^(?:AGENTS\.md|skills\/[a-z0-9-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md)|workflows\/[a-z0-9-]+\.md)$/u;
const hookPath = /^hooks\/[a-z0-9-]+\.json$/u;
const deviceName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
const forbiddenMarker = /authorization\s*:\s*(?:basic|bearer)\s+[a-z0-9+/=_-]+|https?:\/\/[^\s/@:]+:[^\s/@]+@|(?:password|passwd|client[_-]?secret|api[_-]?key)\s*[:=]\s*["']?[a-z0-9+/=_-]{4,}/iu;
const unsupportedText = /[\0\uFEFF\uD800-\uDFFF]/u;

const fileSchema = z.discriminatedUnion("kind", [
	z.strictObject({kind: z.literal("markdown"), path: z.string().max(180), content: z.string().max(MAX_FILE_BYTES)}),
	z.strictObject({kind: z.literal("hook"), path: z.string().max(180), handler: z.string().max(80)}),
]);
const inventorySchema = z.array(fileSchema).max(MAX_FILES);
const manifestSchema = z.array(z.strictObject({path: z.string().max(180), sha256: digestSchema})).max(MAX_FILES);
const revisionSchema = z.strictObject({
	id: digestSchema,
	parent: digestSchema.nullable(),
	author: authorSchema,
	rollbackOf: digestSchema.nullable(),
	files: inventorySchema,
	manifest: manifestSchema,
	diff: z.string().max(PROPOSAL_BYTES),
});
const headSchema = z.strictObject({
	hostId: z.string().min(1).max(128),
	epoch: epochSchema.nullable(),
	revision: digestSchema.nullable(),
});
const proposalSchema = z.strictObject({
	kind: z.literal("proposal"),
	schemaVersion: z.literal(1),
	base: headSchema,
	author: authorSchema,
	files: inventorySchema,
	diff: z.string().max(PROPOSAL_BYTES),
});
const proposalRecordSchema = proposalSchema.extend({
	origin: z.enum(["host", "lane"]).optional(),
	nonce: epochSchema.optional(),
}).refine(({origin, nonce}) => (origin === undefined) === (nonce === undefined));
const stateSchema = z.strictObject({
	kind: z.literal("approved"),
	schemaVersion: z.literal(1),
	epoch: epochSchema,
	revisions: z.array(revisionSchema).max(MAX_REVISIONS),
});
const draftSchema = z.strictObject({author: authorSchema, files: inventorySchema});

export type AgentProfileFile = z.infer<typeof fileSchema>;
export type AgentProfileHead = z.infer<typeof headSchema>;
export type AgentProfileDraft = {author: string; files: readonly AgentProfileFile[]};
export type AgentProfileRevision = z.infer<typeof revisionSchema>;
export type ProfileState = z.infer<typeof stateSchema>;
export type ProfileProposal = z.infer<typeof proposalSchema>;
export type ProposalOrigin = NonNullable<z.infer<typeof proposalRecordSchema>["origin"]>;

type ProfileErrorCode = "INVALID" | "FORBIDDEN" | "CONFLICT" | "MISSING" | "LIMIT" | "UNSAFE" | "BUSY" | "IO";

export class AgentProfileError extends Error {
	constructor(readonly code: ProfileErrorCode, message: string) {
		super(message);
		this.name = "AgentProfileError";
	}
}

export function sha256(bytes: string | Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function checkedDigest(value: string): string {
	if (!digestSchema.safeParse(value).success) throw new AgentProfileError("INVALID", "Invalid profile digest");
	return value;
}

export function checkedHead(value: AgentProfileHead): AgentProfileHead {
	const parsed = headSchema.safeParse(value);
	if (!parsed.success || (parsed.data.epoch === null && parsed.data.revision !== null)) {
		throw new AgentProfileError("INVALID", "Invalid profile head");
	}
	checkText(parsed.data.hostId, "hostId");
	return parsed.data;
}

function checkText(value: string, field: string): void {
	if (value.split(/[\r\n]/u).some((line) => line.length > MAX_LINE_LENGTH)) {
		throw new AgentProfileError("LIMIT", `Profile line exceeds limit in ${field}`);
	}
	if (unsupportedText.test(value) || forbiddenMarker.test(value) || scanForSecrets(value).length > 0) {
		throw new AgentProfileError("FORBIDDEN", `Forbidden profile content in ${field}`);
	}
}

function checkInventory(files: AgentProfileFile[], handlers?: ReadonlySet<string>): AgentProfileFile[] {
	const paths = new Set<string>();
	for (const [index, file] of files.entries()) {
		const field = `files[${index}]`;
		checkText(file.path, `${field}.path`);
		const pathPattern = file.kind === "markdown" ? textPath : hookPath;
		const pathSegments = file.path.split("/");
		if (!pathPattern.test(file.path) || pathSegments.some((segment) => !slug.test(segment.split(".", 1)[0].toLowerCase())
			|| deviceName.test(segment))) {
			throw new AgentProfileError("INVALID", `Invalid profile destination in ${field}.path`);
		}
		const key = file.path.toLowerCase();
		if ([...paths].some((path) => key === path || path.startsWith(key + "/") || key.startsWith(path + "/"))) {
			throw new AgentProfileError("INVALID", `Conflicting profile destination in ${field}.path`);
		}
		paths.add(key);
		if (file.kind === "markdown") {
			if (Buffer.byteLength(file.content) > MAX_FILE_BYTES) {
				throw new AgentProfileError("LIMIT", `Profile file exceeds limit in ${field}.content`);
			}
			checkText(file.content, `${field}.content`);
		} else {
			checkText(file.handler, `${field}.handler`);
			if (!slug.test(file.handler) || (handlers !== undefined && !handlers.has(file.handler))) {
				throw new AgentProfileError("INVALID", `Unknown hook handler in ${field}.handler`);
			}
		}
	}
	return [...files].sort((left, right) => left.path < right.path ? -1 : left.path === right.path ? 0 : 1);
}

export function validateDraft(input: AgentProfileDraft, handlers?: ReadonlySet<string>): AgentProfileDraft {
	const parsed = draftSchema.safeParse(input);
	if (!parsed.success) throw new AgentProfileError("INVALID", "Invalid profile draft");
	const {author, files} = parsed.data;
	encode(files, PROPOSAL_BYTES);
	checkText(author, "author");
	return {author, files: checkInventory(files, handlers)};
}

function fileContent(file: AgentProfileFile): string {
	return file.kind === "markdown" ? file.content : JSON.stringify({handler: file.handler}) + "\n";
}

export function profileDiff(before: readonly AgentProfileFile[], after: readonly AgentProfileFile[]): string {
	const beforeFiles = new Map(before.map((file) => [file.path, file]));
	const afterFiles = new Map(after.map((file) => [file.path, file]));
	const paths = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].sort();
	const changes: string[] = [];
	for (const path of paths) {
		const oldFile = beforeFiles.get(path);
		const newFile = afterFiles.get(path);
		if (JSON.stringify(oldFile) === JSON.stringify(newFile)) continue;
		const oldPath = oldFile === undefined ? "/dev/null" : path;
		const newPath = newFile === undefined ? "/dev/null" : path;
		const oldText = oldFile === undefined ? "" : fileContent(oldFile);
		const newText = newFile === undefined ? "" : fileContent(newFile);
		const patch = oldFile === undefined || newFile === undefined
			? createTwoFilesPatch(oldPath, newPath, oldText, newText)
			: createTwoFilesPatch(oldPath, newPath, oldText, newText, undefined, undefined, {maxEditLength: MAX_DIFF_EDIT_LENGTH})
				?? createTwoFilesPatch(oldPath, "/dev/null", oldText, "") + "\n"
					+ createTwoFilesPatch("/dev/null", newPath, "", newText);
		changes.push(patch);
	}
	const diff = changes.join("\n");
	if (Buffer.byteLength(diff) > PROPOSAL_BYTES) throw new AgentProfileError("LIMIT", "Profile diff exceeds limit");
	return diff;
}

export function revisionFor(
	previous: AgentProfileRevision | undefined, author: string, files: readonly AgentProfileFile[], rollbackOf: string | null,
): AgentProfileRevision {
	const payload = {
		parent: previous?.id ?? null,
		author,
		rollbackOf,
		files: [...files],
		manifest: files.map((file) => ({path: file.path, sha256: sha256(fileContent(file))})),
		diff: profileDiff(previous?.files ?? [], files),
	};
	return {id: sha256(JSON.stringify(payload)), ...payload};
}

export function encode(value: unknown, limit: number): string {
	const text = JSON.stringify(value);
	if (Buffer.byteLength(text) > limit) throw new AgentProfileError("LIMIT", "Profile record exceeds limit");
	return text;
}

function parseRecord<TRecord>(bytes: Uint8Array, schema: z.ZodType<TRecord>, limit: number): TRecord {
	if (bytes.byteLength > limit) throw new AgentProfileError("LIMIT", "Profile record exceeds limit");
	let raw: string;
	let value: unknown;
	try {
		raw = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
		value = JSON.parse(raw);
	} catch {
		throw new AgentProfileError("INVALID", "Invalid profile record encoding");
	}
	const decoded = schema.safeParse(value);
	if (!decoded.success || JSON.stringify(decoded.data) !== raw) {
		throw new AgentProfileError("INVALID", "Invalid profile record");
	}
	return decoded.data;
}

export function decodeProposal(
	bytes: Uint8Array, digest: string,
): {proposal: ProfileProposal; origin: ProposalOrigin | undefined} {
	if (sha256(bytes) !== digest) throw new AgentProfileError("INVALID", "Proposal digest mismatch");
	const {origin, nonce, ...proposal} = parseRecord(bytes, proposalRecordSchema, PROPOSAL_RECORD_BYTES);
	if (nonce === undefined && bytes.byteLength > PROPOSAL_BYTES) {
		throw new AgentProfileError("LIMIT", "Profile record exceeds limit");
	}
	checkedHead(proposal.base);
	const checked = validateDraft({author: proposal.author, files: proposal.files});
	if (proposal.base.epoch === null || JSON.stringify(checked.files) !== JSON.stringify(proposal.files)) {
		throw new AgentProfileError("INVALID", "Invalid proposal base or inventory");
	}
	return {proposal, origin};
}

export function decodeState(bytes: Uint8Array): ProfileState {
	const state = parseRecord(bytes, stateSchema, STATE_BYTES);
	const previousRevisions = new Map<string, AgentProfileRevision>();
	let previous: AgentProfileRevision | undefined;
	for (const revision of state.revisions) {
		const {files} = validateDraft({author: revision.author, files: revision.files});
		const expected = revisionFor(previous, revision.author, files, revision.rollbackOf);
		const source = revision.rollbackOf === null ? revision : previousRevisions.get(revision.rollbackOf);
		if (JSON.stringify(expected) !== JSON.stringify(revision) || previousRevisions.has(revision.id)
			|| JSON.stringify(source?.files) !== JSON.stringify(files)) {
			throw new AgentProfileError("INVALID", "Invalid approved profile history");
		}
		previousRevisions.set(revision.id, revision);
		previous = revision;
	}
	return state;
}

export function appendRevision(state: ProfileState, revision: AgentProfileRevision): ProfileState {
	if (state.revisions.length >= MAX_REVISIONS) throw new AgentProfileError("LIMIT", "Profile history is full");
	return {...state, revisions: [...state.revisions, revision]};
}
