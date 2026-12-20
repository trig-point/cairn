import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { saveMemberConfigCopy } from "../src/member-config-copy.ts";

const CONFIG_NAME = "config.json";

async function withConfig(text: string, body: (configPath: string, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-member-copy-"));
  try {
    const configPath = join(directory, CONFIG_NAME);
    await writeFile(configPath, text);
    await body(configPath, directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
}


void test("the copy equals the config byte for byte, as a separate file, for every generated text", async () => {
  const text = fc.tuple(fc.constantFrom("", "﻿"), fc.array(fc.oneof(fc.string({ unit: "grapheme" }), fc.constantFrom("\r\n", "\n", "\t", "é", "\u0000")), { maxLength: 8 }))
    .map(([mark, parts]) => mark + parts.join(""));
  await fc.assert(fc.asyncProperty(text, async (generated) => {
    await withConfig(generated, async (configPath, directory) => {
      const copyPath = await saveMemberConfigCopy(configPath, generated);
      assert.deepEqual((await readFile(copyPath)).toString("hex"), Buffer.from(generated, "utf8").toString("hex"));
      assert.notEqual((await stat(copyPath, { bigint: true })).ino, (await stat(configPath, { bigint: true })).ino);
      assert.equal((await readdir(directory)).length, 2);
    });
  }), { numRuns: 20 });
});
