import {defineConfig} from "vitest/config";
import {readTestConcurrency, readTestTimeout, vitestCoverage, vitestShard} from "../../scripts/run-package-tests.mts";
import {vitestFileReport} from "../../scripts/test-file-telemetry.mts";

export const CORPUS_CORE_TEST_HANG_CEILING_MS = readTestTimeout(undefined, "hangCeilingMs");

// A Node stdio surface: relative imports and node: builtins only, and the suite touches the real
// filesystem under an OS temp dir, so the Node environment is required. The hang ceiling is
// headroom for real synchronous sqlite I/O under CI's parallel fork pool, not a value assertion.
const shard = vitestShard(["src/**/*.test.ts"]);

export default defineConfig({
	test: {
		environment: "node",
		globals: false,
		maxWorkers: readTestConcurrency(),
		...shard,
		setupFiles: ["./vitest.setup.ts"],
		globalSetup: "../../test-support/test-run-temp.mts",
		hookTimeout: CORPUS_CORE_TEST_HANG_CEILING_MS,
		testTimeout: readTestTimeout(),
		coverage: vitestCoverage("unit"),
		...vitestFileReport("unit", shard),
	},
});
