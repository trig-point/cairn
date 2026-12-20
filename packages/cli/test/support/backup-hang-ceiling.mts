import { readTestTimeout } from "../../../../scripts/run-package-tests.mts";
export const BACKUP_TEST_HANG_CEILING_MILLISECONDS = readTestTimeout(undefined, "hangCeilingMs");
