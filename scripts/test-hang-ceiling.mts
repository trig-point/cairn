import { readTestTimeout } from "./run-package-tests.mts";
export const SCRIPT_TEST_HANG_CEILING_MILLISECONDS = readTestTimeout(undefined, "hangCeilingMs");
