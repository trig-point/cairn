import {createHash} from "node:crypto";
import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {type IncomingMessage, type ServerResponse, createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {
	HUGGING_FACE_ENDPOINT,
	ModelLoadError,
	type ModelSource,
	PINNED_DENSE_MODEL,
	ensureModelFiles,
	modelDirectory,
} from "./model-source.ts";

const GRAPH_BYTES = Buffer.from("onnx graph bytes for the download test");
const TOKENIZER_BYTES = Buffer.from('{"tokenizer": "for the download test"}');

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

const TEST_SOURCE: ModelSource = {
	repo: "test-owner/test-model",
	revision: "0123456789abcdef0123456789abcdef01234567",
	onnxFile: "onnx/model.onnx",
	files: [
		{path: "onnx/model.onnx", sha256: sha256(GRAPH_BYTES)},
		{path: "tokenizer.json", sha256: sha256(TOKENIZER_BYTES)},
	],
};

const SERVED_BY_PATH = new Map<string, Buffer>([
	["onnx/model.onnx", GRAPH_BYTES],
	["tokenizer.json", TOKENIZER_BYTES],
]);

type Handler = (filePath: string, request: IncomingMessage, response: ServerResponse) => void;

function serveCorrectly(filePath: string, _request: IncomingMessage, response: ServerResponse): void {
	const bytes = SERVED_BY_PATH.get(filePath);
	if (bytes === undefined) {
		response.writeHead(404).end();
		return;
	}
	response.writeHead(200, {"content-length": bytes.length}).end(bytes);
}

let cacheRoot: string;
let endpoint: string;
let requestedPaths: string[];
let handler: Handler;
let closeServer: () => Promise<void>;

beforeEach(async () => {
	cacheRoot = await mkdtemp(join(tmpdir(), "cairn-model-source-"));
	requestedPaths = [];
	handler = serveCorrectly;
	const server = createServer((request, response) => {
		const url = request.url ?? "";
		requestedPaths.push(url);
		const prefix = `/${TEST_SOURCE.repo}/resolve/${TEST_SOURCE.revision}/`;
		if (!url.startsWith(prefix)) {
			response.writeHead(404).end();
			return;
		}
		handler(url.slice(prefix.length), request, response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	closeServer = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
});

afterEach(async () => {
	await closeServer();
	await rm(cacheRoot, {recursive: true, force: true});
});

async function filesUnder(directory: string): Promise<string[]> {
	try {
		return (await readdir(directory, {recursive: true, withFileTypes: true}))
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1).replaceAll("\\", "/"))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

async function refusalCode(load: Promise<unknown>): Promise<string> {
	try {
		await load;
	} catch (error) {
		if (error instanceof ModelLoadError) {
			expect(error.message.startsWith(`[${error.code}] `)).toBe(true);
			return error.code;
		}
		throw error;
	}
	throw new Error("expected a ModelLoadError, the load succeeded");
}

describe("ensureModelFiles", () => {
	it("on an empty cache downloads every file by its pinned revision and keeps only verified files", async () => {
		const directory = await ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint);

		expect(directory).toBe(join(cacheRoot, "test-owner_test-model", TEST_SOURCE.revision));
		expect(requestedPaths.sort()).toEqual([
			"/test-owner/test-model/resolve/0123456789abcdef0123456789abcdef01234567/onnx/model.onnx",
			"/test-owner/test-model/resolve/0123456789abcdef0123456789abcdef01234567/tokenizer.json",
		]);
		expect(await readFile(join(directory, "onnx/model.onnx"))).toEqual(GRAPH_BYTES);
		expect(await readFile(join(directory, "tokenizer.json"))).toEqual(TOKENIZER_BYTES);
		expect(await filesUnder(cacheRoot)).toEqual([
			"test-owner_test-model/0123456789abcdef0123456789abcdef01234567/onnx/model.onnx",
			"test-owner_test-model/0123456789abcdef0123456789abcdef01234567/tokenizer.json",
		]);
	});

	it("loads a warm cache without the network and still checks each file's hash", async () => {
		const directory = await ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint);
		requestedPaths = [];
		await closeServer();

		expect(await ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint)).toBe(directory);
		expect(requestedPaths).toEqual([]);

		const corrupted = Buffer.from("tokenizer bytes changed after download");
		await writeFile(join(directory, "tokenizer.json"), corrupted);
		expect(await refusalCode(ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint))).toBe("MODEL_HASH_MISMATCH");
		expect(await readFile(join(directory, "tokenizer.json"))).toEqual(corrupted);
	});

	it("refuses served bytes whose hash is wrong, even when the source vouches for them, and saves nothing", async () => {
		const tampered = Buffer.from("not the pinned graph");
		handler = (filePath, request, response) => {
			if (filePath !== "onnx/model.onnx") {
				serveCorrectly(filePath, request, response);
				return;
			}
			// The hub's own digest header agrees with the tampered bytes; only the committed digest may decide.
			response
				.writeHead(200, {"content-length": tampered.length, "x-linked-etag": `"${sha256(tampered)}"`, etag: `"${sha256(tampered)}"`})
				.end(tampered);
		};

		expect(await refusalCode(ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint))).toBe("MODEL_HASH_MISMATCH");
		expect(await filesUnder(cacheRoot)).toEqual([]);
	});

	it("refuses an HTTP error by name and saves nothing", async () => {
		handler = (_filePath, _request, response) => {
			response.writeHead(403).end("AccessDenied");
		};

		expect(await refusalCode(ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint))).toBe("MODEL_DOWNLOAD_FAILED");
		expect(await filesUnder(cacheRoot)).toEqual([]);
	});

	it("refuses a download that breaks off partway and leaves no file under the final name", async () => {
		handler = (filePath, _request, response) => {
			const bytes = SERVED_BY_PATH.get(filePath) ?? Buffer.alloc(0);
			response.writeHead(200, {"content-length": bytes.length});
			response.write(bytes.subarray(0, 8), () => response.socket?.destroy());
		};

		expect(await refusalCode(ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint))).toBe("MODEL_DOWNLOAD_FAILED");
		expect(await filesUnder(cacheRoot)).toEqual([]);
	});

	it("refuses an unreachable source by name", async () => {
		await closeServer();

		expect(await refusalCode(ensureModelFiles(cacheRoot, TEST_SOURCE, endpoint))).toBe("MODEL_SOURCE_UNREACHABLE");
		expect(await filesUnder(cacheRoot)).toEqual([]);
	});
});

describe("the pinned dense model", () => {
	it("is bge-small-en-v1.5 fp32 at one revision, with each digest committed here", () => {
		expect(HUGGING_FACE_ENDPOINT).toBe("https://huggingface.co");
		expect(PINNED_DENSE_MODEL.repo).toBe("Xenova/bge-small-en-v1.5");
		expect(PINNED_DENSE_MODEL.revision).toBe("ea104dacec62c0de699686887e3f920caeb4f3e3");
		expect(PINNED_DENSE_MODEL.onnxFile).toBe("onnx/model.onnx");
		expect(PINNED_DENSE_MODEL.files).toEqual([
			{path: "onnx/model.onnx", sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35"},
			{path: "tokenizer.json", sha256: "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"},
			{path: "config.json", sha256: "fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350"},
			{path: "tokenizer_config.json", sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3"},
			{path: "special_tokens_map.json", sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3"},
		]);
		expect(modelDirectory("/cache", PINNED_DENSE_MODEL)).toBe(
			join("/cache", "Xenova_bge-small-en-v1.5", "ea104dacec62c0de699686887e3f920caeb4f3e3"),
		);
	});
});
