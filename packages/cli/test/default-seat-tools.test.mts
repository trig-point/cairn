import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { discoverSeatTools } from "@cairn/critic-harness";
import { defaultSeatTools } from "../src/review-panel/default-seat-tools.ts";

void test("an unavailable or overlapping corpus server drops only the knowledge base, names both tools and leaves seats launchable", async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-default-seat-tools-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const server = join(repo, "packages", "corpus", "server.mjs");
  mkdirSync(dirname(server), { recursive: true });
  writeFileSync(server, "");
  const configHome = join(root, "config");
  context.mock.property(process, "env", { ...process.env, XDG_CONFIG_HOME: configHome, HOME: root, PATH: dirname(process.execPath) });
  const unconfigured = await defaultSeatTools(repo, true);
  const base = buildInstallConfig({ role: "member", nodeId: "host-node", uplinkUrl: "ws://127.0.0.1:9", environment: { HOME: root, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(root, "state") } });
  const path = resolveConfigFilePath(process.env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...base, connector: { ...base.connector, corpusMcpHost: { nodePath: process.execPath, serverPath: server } },
    corpus: { ...base.corpus, canonicalNodeId: "other-node" } }));
  const overlapping = await defaultSeatTools(repo, true);
  for (const round of [unconfigured, overlapping]) {
    assert.equal(round.tools?.corpus, undefined);
    assert.match(round.warnings.join(), /cairn_search, cairn_get/u);
    assert.equal(discoverSeatTools(repo, round.tools).corpus, undefined);
  }
});
