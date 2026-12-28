import {homedir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

const {ensureModelFiles, flagEmbeddingInit} = vi.hoisted(() => ({
	ensureModelFiles: vi.fn<(cacheRoot: string) => Promise<string>>(),
	flagEmbeddingInit: vi.fn<(options: unknown) => Promise<unknown>>(),
}));

vi.mock("./model-source.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("./model-source.ts")>()),
	ensureModelFiles,
}));

vi.mock("fastembed", () => ({
	FlagEmbedding: {init: flagEmbeddingInit},
	EmbeddingModel: {CUSTOM: "custom", BGESmallENV15: "fast-bge-small-en-v1.5"},
}));

const {ModelLoadError} = await import("./model-source.ts");

let stderrLines: string[];

beforeEach(() => {
	vi.resetModules();
	ensureModelFiles.mockReset();
	flagEmbeddingInit.mockReset();
	stderrLines = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		stderrLines.push(String(chunk));
		return true;
	});
	process.env.CAIRN_FASTEMBED_CACHE = "/model-cache-root";
});

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env.CAIRN_FASTEMBED_CACHE;
});

describe("the embedder loads only the verified pinned model", () => {
	it("hands fastembed the verified directory and the pinned graph, never its own download", async () => {
		ensureModelFiles.mockResolvedValue("/model-cache-root/verified");
		flagEmbeddingInit.mockResolvedValue({queryEmbed: () => Promise.resolve([3, 4])});
		const {embedQuery} = await import("./embed.ts");

		expect(await embedQuery("a query")).toEqual(Float32Array.from([0.6, 0.8]));
		expect(ensureModelFiles).toHaveBeenCalledWith("/model-cache-root");
		expect(flagEmbeddingInit).toHaveBeenCalledTimes(1);
		expect(flagEmbeddingInit.mock.calls[0][0]).toEqual({
			model: "custom",
			modelAbsoluteDirPath: "/model-cache-root/verified",
			modelName: "onnx/model.onnx",
			maxLength: 512,
		});
	});

	it("downloads into the home cache folder whatever XDG_CACHE_HOME says", async () => {
		delete process.env.CAIRN_FASTEMBED_CACHE;
		vi.stubEnv("XDG_CACHE_HOME", "/moved-cache");
		ensureModelFiles.mockResolvedValue("/verified");
		flagEmbeddingInit.mockResolvedValue({queryEmbed: () => Promise.resolve([3, 4])});
		const {embedQuery} = await import("./embed.ts");

		await embedQuery("a query");
		expect(ensureModelFiles).toHaveBeenCalledWith(join(homedir(), ".cache", "cairn", "fastembed"));
		vi.unstubAllEnvs();
	});

	it.each([
		["MODEL_HASH_MISMATCH", "cached onnx/model.onnx has SHA-256 0000, expected 828e"],
		["MODEL_DOWNLOAD_FAILED", "the pinned source answered HTTP 403 for onnx/model.onnx"],
		["MODEL_SOURCE_UNREACHABLE", "could not reach the pinned source to download onnx/model.onnx"],
	] as const)("a %s refusal marks the embedder unavailable with its name, and fastembed never runs", async (code, detail) => {
		ensureModelFiles.mockRejectedValue(new ModelLoadError(code, detail));
		const {embedPassages, embedQuery, embedderUnavailable, denseEnabled} = await import("./embed.ts");
		process.env.CAIRN_DISABLE_DENSE = "0";

		expect(await embedQuery("a query")).toBeNull();
		expect(embedderUnavailable()).toBe(true);
		expect(denseEnabled()).toBe(false);
		expect(await embedPassages(["a passage"])).toBeNull();
		expect(flagEmbeddingInit).not.toHaveBeenCalled();
		expect(stderrLines.join("")).toContain(`degrading to BM25: [${code}] ${detail}`);
	});
});
