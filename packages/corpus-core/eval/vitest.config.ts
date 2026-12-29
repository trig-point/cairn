import {fileURLToPath} from "node:url";
import {defineConfig} from "vitest/config";
import {readTestConcurrency, readTestTimeout, vitestCoverage, vitestShard} from "../../../scripts/run-package-tests.mts";
import {vitestFileReport} from "../../../scripts/test-file-telemetry.mts";

import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../vitest.config.ts";

// Run from the package directory (`vitest run --config eval/vitest.config.ts`), so paths are package-relative.
// The package suite's setup (temporary HOME, dense layer off, embedder startup forbidden) applies here too.
const shard = vitestShard(["eval/**/*.test.ts"]);

export default defineConfig({
	test: {
		environment: "node",
		globals: false,
		maxWorkers: readTestConcurrency(),
		...shard,
		setupFiles: ["./vitest.setup.ts"],
		globalSetup: fileURLToPath(new URL("../../../test-support/test-run-temp.mts", import.meta.url)),
		hookTimeout: CORPUS_CORE_TEST_HANG_CEILING_MS,
		testTimeout: readTestTimeout(),
		coverage: vitestCoverage("eval", ["src", "eval"]),
		...vitestFileReport("eval", shard),
	},
});
