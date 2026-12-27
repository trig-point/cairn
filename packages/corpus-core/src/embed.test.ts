import {describe, expect, it, vi} from "vitest";
import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../vitest.config.ts";

// Keep native startup mocked and leave warmup unresolved to test the degraded path.
const {embed, queryEmbed, warmupStarted} = vi.hoisted(() => {
	let resolveWarmupStarted: () => void = () => undefined;
	const warmupStarted = new Promise<void>((resolve) => {
		resolveWarmupStarted = resolve;
	});
	const queryEmbed = vi.fn(() => {
		resolveWarmupStarted();
		return new Promise<never>(() => undefined);
	});
	const embed = vi.fn((): unknown => new Promise<never>(() => undefined));
	return {embed, queryEmbed, warmupStarted};
});

vi.mock("fastembed", () => ({
	FlagEmbedding: {init: () => ({queryEmbed, embed})},
	EmbeddingModel: {CUSTOM: "custom"},
}));
vi.mock("./model-source.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("./model-source.ts")>()),
	ensureModelFiles: () => Promise.resolve("/verified-model-directory"),
}));
process.env.CAIRN_EMBED_INIT_TIMEOUT_MS = String(CORPUS_CORE_TEST_HANG_CEILING_MS);

const {embedPassages, embedQuery, embedderUnavailable, embedderUnavailableReason, denseEnabled, denseUnavailableReason, withTimeout} = await import("./embed.ts");

describe("withTimeout", () => {

	it("rejects when the promise never settles", async () => {
		vi.useFakeTimers();
		try {
			const stalledPromise = withTimeout(new Promise<never>(() => undefined), CORPUS_CORE_TEST_HANG_CEILING_MS, "stall");
			const rejectionAssertion = expect(stalledPromise).rejects.toThrow(`stall timed out after ${CORPUS_CORE_TEST_HANG_CEILING_MS}ms`);
			await vi.advanceTimersByTimeAsync(CORPUS_CORE_TEST_HANG_CEILING_MS);
			await rejectionAssertion;
		} finally {
			vi.useRealTimers();
		}
	});

});

describe("embedder init stall → BM25 degrade (CAI-135)", () => {
	it("returns null + marks the embedder unavailable instead of hanging", async () => {
		process.env.CAIRN_DISABLE_DENSE = "0";
		expect(denseEnabled()).toBe(true); // healthy until the first stall
		expect(embedderUnavailableReason()).toBeNull();
		expect(denseUnavailableReason()).toBeNull();
		vi.useFakeTimers();
		try {
			const passagesPromise = embedPassages(["a passage to embed"]);
			await warmupStarted;
			await vi.advanceTimersByTimeAsync(CORPUS_CORE_TEST_HANG_CEILING_MS);
			const passageVectors = await passagesPromise;
			expect(passageVectors).toBeNull();
		} finally {
			vi.useRealTimers();
		}
		expect(embedderUnavailable()).toBe(true);
		expect(denseEnabled()).toBe(false);
	});

	it("short-circuits subsequent dense calls once unavailable", async () => {
		// state carries from the prior test: embedder already marked unavailable
		expect(await embedQuery("a query")).toBeNull();
		expect(await embedPassages(["more text"])).toBeNull();
	});
});

describe("the reason dense search is off (CAI-2457)", () => {
	it("records the load failure on one line once the embedder is unavailable", () => {
		// state carries from the stall above; the suite setup turns dense off before each test
		process.env.CAIRN_DISABLE_DENSE = "0";
		const expected = `embedder load timed out after ${CORPUS_CORE_TEST_HANG_CEILING_MS}ms`;
		expect(embedderUnavailableReason()).toBe(expected);
		expect(denseUnavailableReason()).toEqual({code: "embedder-not-loaded", detail: `the search model is not loaded (${expected})`});
	});

});

describe("how many passages the model takes at once", () => {
	it("hands the model four passages at a time", async () => {
		vi.resetModules();
		queryEmbed.mockImplementationOnce(() => Promise.resolve([1]) as never);
		embed.mockImplementationOnce(async function* () { yield [[1, 0]]; });
		process.env.CAIRN_DISABLE_DENSE = "0";
		const fresh = await import("./embed.ts");

		expect(await fresh.embedPassages(["a passage"])).toHaveLength(1);
		expect(embed).toHaveBeenCalledWith(["a passage"], 4);
	});
});
