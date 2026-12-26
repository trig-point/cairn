import {defineConfig} from "vitest/config";
import {readTestConcurrency, readTestTimeout, vitestCoverage, vitestShard} from "../../scripts/run-package-tests.mts";
import {vitestFileReport} from "../../scripts/test-file-telemetry.mts";

// @cairn/core is framework-free; its modules use relative imports only, so no
// `@/` alias is needed (unlike the app's vitest config).
export default defineConfig({
	test: {
		environment: "node",
		globals: false,
		globalSetup: "../../test-support/test-run-temp.mts",
		maxWorkers: readTestConcurrency(),
		testTimeout: readTestTimeout(),
		...vitestShard(["src/**/*.test.ts"]),
		coverage: vitestCoverage("unit"),
		...vitestFileReport("unit"),
	},
});
