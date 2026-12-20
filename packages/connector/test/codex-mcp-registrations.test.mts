/*
 * The registration reader against a fake codex on PATH that prints the shapes codex 0.157 prints:
 * `mcp list --json` carries no disabled_tools key, `mcp get <name> --json` does (CAI-2070).
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";

import { codexCorpusMcpFlags, codexMcpRegistrationReader } from "../src/actions/launch-flags.ts";

const POSIX_ONLY = process.platform === "win32" ? "POSIX shell fake; Windows is covered by the smoke" : false;

// Answers `mcp list --json` and `mcp get <name> --json` from files beside it; anything else exits 2.
const FAKE_CODEX = `#!/bin/sh
here=$(dirname "$0")
if [ "$1 $2 $3" = "mcp list --json" ]; then cat "$here/list.json"; exit 0; fi
if [ "$1 $2 $4" = "mcp get --json" ] && [ -f "$here/get-$3.json" ]; then cat "$here/get-$3.json"; exit 0; fi
if [ "$1 $2 $4" = "mcp get --json" ]; then echo "Error: No MCP server named '$3' found." >&2; exit 1; fi
exit 2
`;

const LISTED_AIDB = {
  name: "cairn-aidb",
  enabled: true,
  disabled_reason: null,
  transport: { type: "stdio", command: "node", args: ["/opt/aidb/server.mjs"] },
  startup_timeout_sec: null,
  tool_timeout_sec: null,
  auth_status: "unsupported",
};

function getOutput(disabledTools: readonly string[] | null): Record<string, unknown> {
  return {
    name: "cairn-aidb",
    enabled: true,
    disabled_reason: null,
    transport: { type: "stdio", command: "node", args: ["/opt/aidb/server.mjs"] },
    enabled_tools: null,
    disabled_tools: disabledTools,
    startup_timeout_sec: null,
    tool_timeout_sec: null,
  };
}

async function fakeCodex(files: Readonly<Record<string, unknown>>) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-fake-codex-mcp-"));
  writeFileSync(join(directory, "codex"), FAKE_CODEX);
  chmodSync(join(directory, "codex"), 0o755);
  for (const [fileName, contents] of Object.entries(files)) {
    writeFileSync(join(directory, fileName), typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  const SHELL = join(directory, "login-shell");
  await writeFixtureLoginShell(SHELL);
  return { directory, env: { SHELL, PATH: `${directory}:/bin:/usr/bin` } };
}

void test("a tool the user disabled on cairn-aidb stays disabled when mcp list omits the field", { skip: POSIX_ONLY }, async () => {
  const codex = await fakeCodex({ "list.json": [LISTED_AIDB], "get-cairn-aidb.json": getOutput(["review_backfill"]) });
  try {
    const read = await codexMcpRegistrationReader({ env: codex.env })();
    assert.equal(read.read, true, JSON.stringify(read));
    if (!read.read) return;
    const outcome = codexCorpusMcpFlags({
      kind: "codex",
      host: { nodePath: "/opt/node", serverPath: "/opt/server.mjs" },
      registrations: read.registrations,
    });
    assert.ok(outcome.accepted);
    const override = outcome.flags.find((flag) => flag.startsWith("mcp_servers.cairn-aidb.disabled_tools="));
    assert.match(override ?? "no cairn-aidb override", /\['review_backfill','aidb_backlinks',/u);
  } finally {
    rmSync(codex.directory, { recursive: true, force: true });
  }
});

void test("a null disabled_tools from mcp get is a verified empty list", { skip: POSIX_ONLY }, async () => {
  const codex = await fakeCodex({ "list.json": [LISTED_AIDB], "get-cairn-aidb.json": getOutput(null) });
  try {
    assert.deepEqual(await codexMcpRegistrationReader({ env: codex.env })(), {
      read: true,
      registrations: [{ name: "cairn-aidb", enabled: true, disabledTools: [] }],
    });
  } finally {
    rmSync(codex.directory, { recursive: true, force: true });
  }
});

void test("mcp get output without a disabled_tools key is a failed read, never an empty list", { skip: POSIX_ONLY }, async () => {
  const withoutKey = getOutput(null);
  delete withoutKey.disabled_tools;
  const codex = await fakeCodex({ "list.json": [LISTED_AIDB], "get-cairn-aidb.json": withoutKey });
  try {
    const read = await codexMcpRegistrationReader({ env: codex.env })();
    assert.equal(read.read, false);
    if (read.read) return;
    assert.match(read.reason, /disabled_tools/u);
  } finally {
    rmSync(codex.directory, { recursive: true, force: true });
  }
});

void test("a failed mcp get for a listed cairn-aidb is a failed read", { skip: POSIX_ONLY }, async () => {
  const codex = await fakeCodex({ "list.json": [LISTED_AIDB] });
  try {
    const read = await codexMcpRegistrationReader({ env: codex.env })();
    assert.equal(read.read, false);
    if (read.read) return;
    assert.match(read.reason, /mcp get cairn-aidb/u);
  } finally {
    rmSync(codex.directory, { recursive: true, force: true });
  }
});
