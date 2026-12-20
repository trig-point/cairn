import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const SMOKE_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..", "smoke");

void test("the gateway smoke passes end to end against echo balancers with the stand-in agent", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  skip: process.platform === "win32" ? "the stand-in agent runs through its shebang" : false,
}, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-gateway-smoke-test-"));
  try {
    const keyPath = join(scratch, "gateway-client-key");
    writeFileSync(keyPath, "clk-smoke\n", { mode: 0o600 });
    const caPath = join(scratch, "teamclaude-ca.pem");
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\n");
    const agent = join(SMOKE_DIRECTORY, "fake-agent.mts");
    const outcome = await new Promise<Readonly<{ code: number; stdout: string }>>((settle) => {
      execFile(process.execPath, [
        join(SMOKE_DIRECTORY, "model-gateway.mts"), "--local-relay", "echo", "--client-key", keyPath, "--teamclaude-ca", caPath,
        "--claude-bin", agent, "--codex-bin", agent, "--agent-timeout-seconds", "60",
      ], { encoding: "utf8" }, (error, stdout) => settle({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout }));
    });
    assert.deepEqual(outcome.stdout.trim().split("\n"), [
      "claude: GATEWAY-SMOKE-OK through the relay (1 streams)",
      "codex: GATEWAY-SMOKE-OK through the relay (1 streams, 1 WebSocket upgrade)",
      "PASS",
    ]);
    assert.equal(outcome.code, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
