import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { configFile, corpusToolsReader, registeredEntry } from "../src/mcp-registration.ts";

for (const [cli, name, content, expected] of [
  ["claude", "a registered server", JSON.stringify({ mcpServers: { "cairn-corpus": { env: { KEY: "secret-value" } } } }), "registered"],
  ["claude", "no file", undefined, "missing"],
  ["claude", "a file without the server", JSON.stringify({ mcpServers: {} }), "missing"],
  ["claude", "an unreadable file", "{\"mcpServers\": secret-value", undefined],
  ["gemini", "a registered server", JSON.stringify({ mcpServers: { "cairn-corpus": { env: { KEY: "secret-value" }, disabled: false } } }), "registered"],
  ["gemini", "a server that is switched off", JSON.stringify({ mcpServers: { "cairn-corpus": { disabled: true } } }), "disabled"],
  ["gemini", "an empty file", "", "missing"],
  ["gemini", "an unreadable file", "{\"mcpServers\": secret-value", undefined],
] as const) {
  void test(`${cli}'s tool registration from ${name} is reported as yes, no or nothing`, async context => {
    const home = await mkdtemp(join(tmpdir(), "corpus-tools-"));
    context.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    if (content !== undefined) await writeFile(configFile(cli, {}, home), content);
    const said: string[] = [];
    const read = corpusToolsReader({}, home, true, line => said.push(line));
    // Every heartbeat reads again, so an unreadable file is said once.
    const all = { claude: "missing", codex: "registered", gemini: "missing", [cli]: expected };
    const report = Object.fromEntries(Object.entries(all).filter(([, state]) => state !== undefined));
    assert.deepEqual([read(), read()], [report, report]);
    assert.deepEqual(said, expected === undefined ? [`${cli} tool registration unread (not JSON); not reported`] : []);
  });
}

void test("a connector without a corpus host reports codex as without the tool", async context => {
  const home = await mkdtemp(join(tmpdir(), "corpus-tools-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(corpusToolsReader({}, home, false)().codex, "missing");
});

void test("a file that cannot be parsed is named by its path alone, and only Gemini's may be empty", async context => {
  const home = await mkdtemp(join(tmpdir(), "corpus-tools-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  for (const [cli, file] of [["claude", join(home, ".claude.json")], ["codex", join(home, ".codex", "config.toml")], ["gemini", join(home, ".gemini", "config", "mcp_config.json")]] as const) {
    assert.equal(configFile(cli, {}, home), file);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'made-up-key"');
    await assert.rejects(registeredEntry(cli, file), (error: Error) => {
      assert.equal(error.message, `cannot read ${file}`);
      assert.doesNotMatch(inspect(error, { showHidden: true }), /made-up/u);
      return true;
    });
  }
  await writeFile(configFile("gemini", {}, home), "\n");
  assert.equal(await registeredEntry("gemini", configFile("gemini", {}, home)), undefined);
  await writeFile(configFile("claude", {}, home), "");
  await assert.rejects(registeredEntry("claude", configFile("claude", {}, home)));
});
