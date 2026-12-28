import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { corpusToolsReader } from "../src/mcp-registration.ts";

for (const [name, content, expected] of [
  ["a registered server", JSON.stringify({ mcpServers: { "cairn-corpus": { env: { KEY: "secret-value" } } } }), { claude: "registered", codex: "registered" }],
  ["no file", undefined, { claude: "missing", codex: "registered" }],
  ["a file without the server", JSON.stringify({ mcpServers: {} }), { claude: "missing", codex: "registered" }],
  ["an unreadable file", "{\"mcpServers\": secret-value", { codex: "registered" }],
] as const) {
  void test(`Claude's tool registration from ${name} is reported as yes, no or nothing`, async context => {
    const home = await mkdtemp(join(tmpdir(), "corpus-tools-"));
    context.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(home, { recursive: true });
    if (content !== undefined) await writeFile(join(home, ".claude.json"), content);
    const said: string[] = [];
    const read = corpusToolsReader({}, home, true, line => said.push(line));
    // Every heartbeat reads again, so an unreadable file is said once.
    assert.deepEqual([read(), read()], [expected, expected]);
    assert.deepEqual(said, "claude" in expected ? [] : ["claude tool registration unread (not JSON); not reported"]);
  });
}

void test("a connector without a corpus host reports codex as without the tool", async context => {
  const home = await mkdtemp(join(tmpdir(), "corpus-tools-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(corpusToolsReader({}, home, false)().codex, "missing");
});
