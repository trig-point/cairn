/*
 * The on-disk vector set the embed job writes and the reference engine reads. Per adapter:
 *
 *   <out>/<adapter>/manifest.json           adapter digest, corpus manifest digest, chunker version, sets
 *   <out>/<adapter>/<set>/set.json          counts, empty inputs, per-file SHA-256, repeat cosine, wall time
 *   <out>/<adapter>/<set>/rows.jsonl        one row per vector, in vector order
 *   <out>/<adapter>/<set>/vectors-NNNNN.f32 little-endian float32, native dimension, SHARD_ROWS rows each
 *
 * Every file is written to a temporary name and renamed, so a crash leaves either the old file or
 * the new one. A shard is the unit a rerun resumes from.
 */
import {createHash} from "node:crypto";
import {endianness} from "node:os";
import {mkdir, readFile, rename, stat, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {z} from "zod";

import {UNIT_NORM_TOLERANCE, vectorNorm} from "./bakeoff-adapters.ts";
import {BakeoffError} from "./bakeoff-errors.ts";

export const VECTOR_SET_SCHEMA_VERSION = 1;
export const SHARD_ROWS = 1024;
export const MANIFEST_FILE = "manifest.json";
export const SET_FILE = "set.json";
export const ROWS_FILE = "rows.jsonl";

export type SetKind = "chunks" | "whole" | "queries";

export const PLAN_FILE = "plan.json";

export function shardFile(index: number): string {
	return `vectors-${String(index).padStart(5, "0")}.f32`;
}

export function isShardFile(name: string): boolean {
	return /^vectors-\d{5}\.f32$/.test(name);
}

export function chunkSetName(targetTokens: number): string {
	return `chunks-${targetTokens}`;
}

export const WHOLE_SET = "whole";
export const QUERY_SET = "queries";

const rowSchema = z.strictObject({
	name: z.string().min(1),
	tokens: z.number().int().nonnegative(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	path: z.string().optional(),
	ordinal: z.number().int().nonnegative().optional(),
	fullTokens: z.number().int().nonnegative().optional(),
	truncated: z.boolean().optional(),
});

export type VectorRow = z.infer<typeof rowSchema>;

const fileSchema = z.strictObject({path: z.string(), sha256: z.string(), bytes: z.number().int().nonnegative()});

const setSchema = z.strictObject({
	schemaVersion: z.literal(VECTOR_SET_SCHEMA_VERSION),
	name: z.string(),
	kind: z.enum(["chunks", "whole", "queries"]),
	targetTokens: z.number().int().positive().nullable(),
	adapterDigest: z.string(),
	planDigest: z.string(),
	rows: z.number().int().nonnegative(),
	dimension: z.number().int().positive(),
	shardRows: z.number().int().positive(),
	documents: z.number().int().nonnegative(),
	empty: z.array(z.strictObject({name: z.string(), reason: z.string()})),
	truncated: z.number().int().nonnegative(),
	tokens: z.strictObject({total: z.number().int().nonnegative(), max: z.number().int().nonnegative()}),
	chunkingPasses: z.number().int().positive(),
	repeatCosine: z.strictObject({input: z.string(), cosine: z.number()}).nullable(),
	run: z.strictObject({wallSeconds: z.number().nonnegative(), shardsEmbedded: z.number().int().nonnegative(), shardsResumed: z.number().int().nonnegative()}),
	files: z.array(fileSchema).min(1),
});

export type SetManifest = z.infer<typeof setSchema>;

const manifestSchema = z.strictObject({
	schemaVersion: z.literal(VECTOR_SET_SCHEMA_VERSION),
	adapter: z.strictObject({name: z.string(), digest: z.string(), definition: z.unknown()}),
	runtimeInfo: z.unknown(),
	corpus: z.strictObject({manifestDigest: z.string(), documentCount: z.number().int().nonnegative()}),
	chunkerVersion: z.string(),
	queries: z.strictObject({source: z.string(), digest: z.string(), count: z.number().int().nonnegative()}),
	sets: z.array(z.strictObject({name: z.string(), file: z.string(), sha256: z.string()})),
	createdAt: z.string(),
});

export type AdapterManifest = z.infer<typeof manifestSchema>;

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export async function atomicWrite(path: string, data: string | Uint8Array): Promise<void> {
	await mkdir(dirname(path), {recursive: true});
	const temporary = `${path}.tmp-${process.pid}`;
	await writeFile(temporary, data);
	await rename(temporary, path);
}

export async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function assertLittleEndian(): void {
	if (endianness() !== "LE") throw new BakeoffError("VECTOR_FILE_INVALID", "vector files are little-endian float32 and this machine is big-endian");
}

export function encodeVectors(vectors: readonly Float32Array[], dimension: number): Uint8Array {
	assertLittleEndian();
	const packed = new Float32Array(vectors.length * dimension);
	vectors.forEach((vector, row) => {
		if (vector.length !== dimension) throw new BakeoffError("VECTOR_DIMENSION_MISMATCH", `row ${row} has ${vector.length} dimensions, the set stores ${dimension}`);
		packed.set(vector, row * dimension);
	});
	return new Uint8Array(packed.buffer);
}

/** Decodes a shard and checks each row is finite and unit length, as the client checked it on arrival. */
export function decodeVectors(bytes: Uint8Array, rows: number, dimension: number, source: string): Float32Array {
	assertLittleEndian();
	if (bytes.byteLength !== rows * dimension * 4) {
		throw new BakeoffError("VECTOR_FILE_INVALID", `${source} holds ${bytes.byteLength} bytes; ${rows} rows of ${dimension} float32 need ${rows * dimension * 4}`);
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const packed = new Float32Array(copy.buffer);
	for (let row = 0; row < rows; row++) {
		const norm = vectorNorm(packed.subarray(row * dimension, (row + 1) * dimension));
		if (!Number.isFinite(norm) || Math.abs(norm - 1) > UNIT_NORM_TOLERANCE) {
			throw new BakeoffError("VECTOR_FILE_INVALID", `${source} row ${row} has norm ${norm}`);
		}
	}
	return packed;
}

export function encodeRows(rows: readonly VectorRow[]): string {
	return rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length > 0 ? "\n" : "");
}

function parseJsonFile<T>(text: string, schema: z.ZodType<T>, source: string): T {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new BakeoffError("VECTOR_FILE_INVALID", `${source}: ${(error as Error).message}`);
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new BakeoffError("VECTOR_FILE_INVALID", `${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	return parsed.data;
}

export function parseSetManifest(text: string, source: string): SetManifest {
	return parseJsonFile(text, setSchema, source);
}

export function parseAdapterManifest(text: string, source: string): AdapterManifest {
	return parseJsonFile(text, manifestSchema, source);
}

export function parseRows(text: string, source: string): VectorRow[] {
	return text
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line, index) => parseJsonFile(line, rowSchema, `${source}:${index + 1}`));
}

async function readBytes(path: string): Promise<Uint8Array> {
	try {
		return new Uint8Array(await readFile(path));
	} catch (error) {
		throw new BakeoffError("VECTOR_FILE_INVALID", `${path}: ${(error as Error).message}`);
	}
}

export interface LoadedSet {
	readonly manifest: SetManifest;
	readonly rows: readonly VectorRow[];
	/** Every row's native vector, packed row after row. */
	readonly vectors: Float32Array;
}

/** Reads one set, refusing any file whose hash differs from the set manifest or whose rows disagree with it. */
export async function loadVectorSet(adapterDir: string, setName: string, expectedAdapterDigest: string, expectedSetSha256?: string): Promise<LoadedSet> {
	const setDir = join(adapterDir, setName);
	const setBytes = await readBytes(join(setDir, SET_FILE));
	if (expectedSetSha256 !== undefined && sha256Hex(setBytes) !== expectedSetSha256) {
		throw new BakeoffError("MANIFEST_MISMATCH", `${join(setDir, SET_FILE)} differs from the SHA-256 the adapter manifest records`);
	}
	const manifest = parseSetManifest(new TextDecoder().decode(setBytes), join(setDir, SET_FILE));
	if (manifest.adapterDigest !== expectedAdapterDigest) {
		throw new BakeoffError("MANIFEST_MISMATCH", `${setDir} was embedded under adapter ${manifest.adapterDigest}; this adapter is ${expectedAdapterDigest}`);
	}
	const verified = async (path: string): Promise<Uint8Array> => {
		const listed = manifest.files.find((file) => file.path === path);
		if (listed === undefined) throw new BakeoffError("VECTOR_FILE_INVALID", `${setDir}: the set manifest lists no ${path}`);
		const bytes = await readBytes(join(setDir, path));
		if (bytes.byteLength !== listed.bytes || sha256Hex(bytes) !== listed.sha256) {
			throw new BakeoffError("VECTOR_FILE_INVALID", `${join(setDir, path)} does not match the SHA-256 or size its set manifest records`);
		}
		return bytes;
	};
	const rows = parseRows(new TextDecoder().decode(await verified(ROWS_FILE)), join(setDir, ROWS_FILE));
	if (rows.length !== manifest.rows) throw new BakeoffError("VECTOR_FILE_INVALID", `${setDir}: ${rows.length} rows listed, the manifest says ${manifest.rows}`);
	const vectors = new Float32Array(manifest.rows * manifest.dimension);
	const shards = Math.ceil(manifest.rows / manifest.shardRows);
	// One shard in memory at a time: a 4B chunk set is close to a gigabyte.
	for (let index = 0; index < shards; index++) {
		const shardRows = Math.min(manifest.shardRows, manifest.rows - index * manifest.shardRows);
		const decoded = decodeVectors(await verified(shardFile(index)), shardRows, manifest.dimension, join(setDir, shardFile(index)));
		vectors.set(decoded, index * manifest.shardRows * manifest.dimension);
	}
	return {manifest, rows, vectors};
}

export async function loadAdapterManifest(adapterDir: string): Promise<AdapterManifest> {
	const path = join(adapterDir, MANIFEST_FILE);
	return parseAdapterManifest(new TextDecoder().decode(await readBytes(path)), path);
}
