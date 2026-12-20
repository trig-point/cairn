import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseCorpusCensus, selectCorpusOwners } from "../src/corpus-restart-census.ts";

type ToolReply = { result: { content: { text: string }[] } };
type Capture = { capture: string; pinDigest: string; launch: { command: string; args: string[] };
  statusBytes: string; listBytes: string };

void test("R1/R2 captured pinned daemon responses prove complete census and every owner across CWDs", async () => {
  const capture = JSON.parse(await readFile(new URL("./fixtures/corpus-restart/captured.txt", import.meta.url), "utf8")) as Capture;
  assert.match(capture.capture, /scratch launchFixture/u);
  assert.equal(capture.pinDigest, "1a08b1375d4f3eee3604402cdd44df2b2817b3844d39a68a4293b3847ab77aab");
  const status: unknown = JSON.parse(capture.statusBytes);
  const reply = JSON.parse(capture.listBytes) as ToolReply;
  const list: unknown = JSON.parse(reply.result.content[0]!.text);
  const result = parseCorpusCensus(status, list);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.pid, 66712);
  assert.equal(result.value.owners.length, 2);
  const expectedIds = ["isolated-9cecfc36f25b8882", "isolated-cb630670e71f7d44"];
  assert.deepEqual(result.value.owners.map(owner => owner.server_id).sort(), expectedIds);
  assert.equal(new Set(result.value.owners.map(owner => owner.cwd)).size, 2);
  const selected = selectCorpusOwners(result.value, capture.launch);
  assert.equal(selected.ok, true);
  if (selected.ok) assert.deepEqual(selected.value.map(owner => owner.server_id).sort(), expectedIds);
});
