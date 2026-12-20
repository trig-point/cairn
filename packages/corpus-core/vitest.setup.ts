/*
 * Redirects HOME, USERPROFILE (what os.homedir() reads on Windows) and CAIRN_RUN_DB into a single
 * temporary tree so a resolver that ignores any of them cannot reach the real caches. The research
 * run store closes itself in @cairn/mcp-research's copy; reaching it from here would invert the
 * dependency direction.
 */
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, afterEach, beforeEach, expect, vi} from "vitest";

import {closeVecStore} from "./src/vec-store.ts";

const {recordEmbedderStartup, recordModelDownload} = vi.hoisted(() => ({
	recordEmbedderStartup: vi.fn(),
	recordModelDownload: vi.fn(),
}));

vi.mock("fastembed", () => ({
	FlagEmbedding: {
		init: (options: unknown) => {
			recordEmbedderStartup(options);
			throw new Error("A corpus-core test reached real embedder startup");
		},
	},
	EmbeddingModel: {BGESmallENV15: "test"},
}));

// The model download runs before fastembed starts, so it needs its own guard: only a test that
// names a local endpoint may reach the real loader.
vi.mock("./src/model-source.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("./src/model-source.ts")>();
	return {
		...original,
		ensureModelFiles: (...loaderArguments: Parameters<typeof original.ensureModelFiles>) => {
			const endpoint = loaderArguments[2];
			if (endpoint === undefined || endpoint === original.HUGGING_FACE_ENDPOINT) {
				recordModelDownload(loaderArguments);
				return Promise.reject(new Error("A corpus-core test reached the real model download"));
			}
			return original.ensureModelFiles(...loaderArguments);
		},
	};
});

const runStoreDir = mkdtempSync(join(tmpdir(), "cairn-run-store-global-"));

beforeEach(() => {
	recordEmbedderStartup.mockClear();
	recordModelDownload.mockClear();
	process.env.HOME = runStoreDir;
	process.env.USERPROFILE = runStoreDir;
	process.env.CAIRN_RUN_DB = join(runStoreDir, "runs.db");
	process.env.CAIRN_DISABLE_DENSE = "1";
});

afterEach(() => {
	expect(recordEmbedderStartup).not.toHaveBeenCalled();
	expect(recordModelDownload).not.toHaveBeenCalled();
});

afterAll(() => {
  // Windows cannot delete the vector cache under runStoreDir while a test's handle is still open.
  closeVecStore();
  rmSync(runStoreDir, {recursive: true, force: true});
});
