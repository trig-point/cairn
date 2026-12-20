import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInstallRecord, RegistryError } from "../src/index.ts";

const RECORD = { version: 1, template: "unavailable-private-template", templateCommit: null,
  writtenAt: "2026-08-13T12:00:00.000Z", values: { POOL_MECHANICAL: "dollars" } };

void test("existing installer records validate without a private checkout or a recorded host", () => {
  assert.deepEqual(parseInstallRecord(RECORD), RECORD);
  assert.deepEqual(parseInstallRecord({ ...RECORD, host: "previous-host", templateCommit: "a".repeat(40) }).values, RECORD.values);
  assert.deepEqual(parseInstallRecord({ ...RECORD, templateCommit: "b".repeat(64), values: {} }).values, {});
});

void test("malformed installer records and injected assignments fail explicitly", () => {
  const malformed: readonly unknown[] = [undefined, null, [], "record", {}, { ...RECORD, version: 2 },
    { ...RECORD, template: "" }, { ...RECORD, template: 1 }, { ...RECORD, host: "" }, { ...RECORD, host: 1 },
    { ...RECORD, templateCommit: undefined }, { ...RECORD, templateCommit: "HEAD" }, { ...RECORD, templateCommit: "a".repeat(39) },
    { ...RECORD, writtenAt: "invalid" }, { ...RECORD, writtenAt: 1 }, { ...RECORD, values: null }, { ...RECORD, values: [] },
    { ...RECORD, values: { POOL_MECHANICAL: 1 } },
  ];
  for (const record of malformed) assert.throws(() => parseInstallRecord(record), RegistryError);
  const injected: readonly [string, string][] = [["POOL_MECHANICAL", "dollars\nMACHINE_NOTE=injected"], ["POOL_MECHANICAL", "dollars\r"],
    ["POOL_MECHANICAL", "dollars\t"], ["POOL_MECHANICAL", "dollars "], ["POOL_MECHANICAL", "dollars\u0000"],
    ["POOL_MECHANICAL", "dollars#note"], ["POOL_MECHANICAL", ""], ["#COMMENT\nPOOL_MECHANICAL", "dollars"]];
  for (const [key, value] of injected) assert.throws(() => parseInstallRecord({ ...RECORD, values: { [key]: value } }), RegistryError);
});
