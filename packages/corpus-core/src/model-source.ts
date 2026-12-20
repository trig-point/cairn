/*
 * @cairn/corpus-core: the pinned, hash-checked source for the dense model (CAI-2456).
 *
 * fastembed 2.1.0's own download (a GCS tarball) now answers 403, and fastembed 3.0.0
 * fetches a different, quantized export from an unpinned `main`. So the model files come
 * from one Hugging Face revision, each checked against its SHA-256 on first download and
 * on every load from cache, and fastembed only runs them (EmbeddingModel.CUSTOM).
 */
import {createHash, randomBytes} from "node:crypto";
import {createReadStream, createWriteStream} from "node:fs";
import {mkdir, rename, rm, stat} from "node:fs/promises";
import {dirname, join} from "node:path";
import {Readable, Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import type {ReadableStream as NodeReadableStream} from "node:stream/web";

export type ModelLoadErrorCode = "MODEL_DOWNLOAD_FAILED" | "MODEL_SOURCE_UNREACHABLE" | "MODEL_HASH_MISMATCH";

/** A refused model load. The message leads with the code so the degrade line names it. */
export class ModelLoadError extends Error {
	readonly code: ModelLoadErrorCode;

	constructor(code: ModelLoadErrorCode, message: string, options?: {cause?: unknown}) {
		super(`[${code}] ${message}`, options);
		this.name = "ModelLoadError";
		this.code = code;
	}
}

interface ModelFile {
	/** Path inside the repository at the pinned revision, also its path in the cache. */
	path: string;
	sha256: string;
}

export interface ModelSource {
	repo: string;
	revision: string;
	/** The ONNX graph fastembed runs; must also appear in `files`. */
	onnxFile: string;
	files: readonly ModelFile[];
}

/** bge-small-en-v1.5 fp32, the same weights as the fastembed cache existing indexes were built with. */
export const PINNED_DENSE_MODEL: ModelSource = {
	repo: "Xenova/bge-small-en-v1.5",
	revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
	onnxFile: "onnx/model.onnx",
	files: [
		{path: "onnx/model.onnx", sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35"},
		{path: "tokenizer.json", sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"},
		{path: "config.json", sha256: "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350"},
		{path: "tokenizer_config.json", sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3"},
		{path: "special_tokens_map.json", sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3"},
	],
};

export const HUGGING_FACE_ENDPOINT = "https://huggingface.co";

/** Where a source's files live under the cache root: one directory per repo and revision. */
export function modelDirectory(cacheRoot: string, source: ModelSource): string {
	return join(cacheRoot, source.repo.replace("/", "_"), source.revision);
}

function fileUrl(endpoint: string, source: ModelSource, filePath: string): string {
	return `${endpoint}/${source.repo}/resolve/${source.revision}/${filePath}`;
}

async function sha256OfFile(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	await pipeline(createReadStream(filePath), hash);
	return hash.digest("hex");
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		return (await stat(filePath)).isFile();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Download one file to a temporary name, verify it, then rename it into place. */
async function downloadVerified(endpoint: string, source: ModelSource, file: ModelFile, finalPath: string): Promise<void> {
	const url = fileUrl(endpoint, source, file.path);
	let response: Response;
	try {
		response = await fetch(url);
	} catch (error) {
		throw new ModelLoadError("MODEL_SOURCE_UNREACHABLE", `could not reach ${url} to download ${file.path}`, {cause: error});
	}
	if (!response.ok || response.body === null) {
		await response.body?.cancel();
		throw new ModelLoadError("MODEL_DOWNLOAD_FAILED", `${url} answered HTTP ${response.status} for ${file.path}`);
	}

	await mkdir(dirname(finalPath), {recursive: true});
	const temporaryPath = `${finalPath}.${process.pid}.${randomBytes(6).toString("hex")}.part`;
	const hash = createHash("sha256");
	const hashing = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			hash.update(chunk);
			callback(null, chunk);
		},
	});
	try {
		try {
			// The DOM lib's ReadableStream type and Node's differ; fetch returns Node's at runtime.
			const body = response.body as unknown as NodeReadableStream<Uint8Array>;
			await pipeline(Readable.fromWeb(body), hashing, createWriteStream(temporaryPath));
		} catch (error) {
			throw new ModelLoadError("MODEL_DOWNLOAD_FAILED", `the download of ${file.path} from ${url} broke off`, {cause: error});
		}
		const actual = hash.digest("hex");
		if (actual !== file.sha256) {
			throw new ModelLoadError(
				"MODEL_HASH_MISMATCH",
				`downloaded ${file.path} has SHA-256 ${actual}, expected ${file.sha256}; it was not saved`,
			);
		}
		await rename(temporaryPath, finalPath);
	} finally {
		await rm(temporaryPath, {force: true});
	}
}

/**
 * Make every file of `source` present and verified under `cacheRoot`, downloading any that are
 * missing, and return the model directory. A cached file whose hash is wrong refuses rather
 * than being replaced: something changed it, and the operator should see that.
 */
export async function ensureModelFiles(
	cacheRoot: string,
	source: ModelSource = PINNED_DENSE_MODEL,
	endpoint: string = HUGGING_FACE_ENDPOINT,
): Promise<string> {
	const directory = modelDirectory(cacheRoot, source);
	for (const file of source.files) {
		const finalPath = join(directory, file.path);
		if (!(await fileExists(finalPath))) {
			await downloadVerified(endpoint, source, file, finalPath);
			continue;
		}
		const actual = await sha256OfFile(finalPath);
		if (actual !== file.sha256) {
			throw new ModelLoadError(
				"MODEL_HASH_MISMATCH",
				`cached ${file.path} for ${source.repo}@${source.revision} has SHA-256 ${actual}, expected ${file.sha256}; delete it to download it again`,
			);
		}
	}
	return directory;
}
