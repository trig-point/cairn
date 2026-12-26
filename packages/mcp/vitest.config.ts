import {defineConfig} from "vitest/config";
import {readTestConcurrency, readTestTimeout, vitestCoverage, vitestShard} from "../../scripts/run-package-tests.mts";
import {vitestFileReport} from "../../scripts/test-file-telemetry.mts";

// A Node stdio server: relative imports and node: builtins only. The setup file points HOME at a
// temporary tree so no test reaches the real caches.
export default defineConfig({
	test: {
		environment: "node",
		globals: false,
		maxWorkers: readTestConcurrency(),
		...vitestShard(["src/**/*.test.ts", "build/**/*.test.ts"]),
		setupFiles: ["./vitest.setup.ts"],
		globalSetup: "../../test-support/test-run-temp.mts",
		testTimeout: readTestTimeout(),
		coverage: vitestCoverage("unit", ["src", "build"]),
		...vitestFileReport("unit"),
	},
});
