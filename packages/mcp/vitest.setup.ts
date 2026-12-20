/*
 * Redirects HOME and CAIRN_RUN_DB into a single temporary tree so a resolver that ignores either
 * variable cannot reach the real caches. The research run store closes itself in @cairn/mcp-research's
 * copy; reaching it from here would invert the dependency direction.
 */
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeEach} from "vitest";

const runStoreDir = mkdtempSync(join(tmpdir(), "cairn-run-store-global-"));

beforeEach(() => {
  process.env.HOME = runStoreDir;
  process.env.CAIRN_RUN_DB = join(runStoreDir, "runs.db");
});

afterAll(() => {
  rmSync(runStoreDir, {recursive: true, force: true});
});
