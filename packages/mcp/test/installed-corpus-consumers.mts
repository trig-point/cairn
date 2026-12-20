#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type CairnConfigInput } from "@cairn/contract/config";
import { assertDestinationAuthorized, assertWriteAuthorized } from "@cairn/corpus-core/corpus-write-guard";

const [configPath, expectedCommit] = process.argv.slice(2);
assert.ok(configPath !== undefined && expectedCommit !== undefined && process.env.HOME !== undefined);
const installed = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
const root = installed.paths.corpusRoot;
await assert.rejects(assertWriteAuthorized(join(root, "snapshots", expectedCommit)), { code: "CORPUS_WRITE_REFUSED", reason: "ROOT_IS_SNAPSHOT" });
await assert.rejects(assertDestinationAuthorized(join(root, "snapshots", expectedCommit, "forbidden.md")), { code: "CORPUS_WRITE_REFUSED", reason: "DESTINATION_IS_SNAPSHOT" });
assert.ok(isDeepStrictEqual(JSON.parse(await readFile(configPath, "utf8")), installed), "member compatibility must not rewrite installed host config");
process.stdout.write("compatibility: snapshot root and destination writes refuse; host config unchanged\n");
