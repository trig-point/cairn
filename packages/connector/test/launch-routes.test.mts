import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LaunchRouteTable } from "../src/launch-routes.ts";

const SENTINEL = "sentinel-made-up-route-secret-cai2048";

function scratchDirectory(): string {
  return mkdtempSync(join(tmpdir(), "cai2048-routes-"));
}

function settingsFile(directory: string, name: string, contents: string): string {
  const path = join(directory, name);
  writeFileSync(path, contents);
  return path;
}

void test("configured routes report their labels and spell their own arguments", () => {
  const directory = scratchDirectory();
  const path = settingsFile(directory, "mitm.json", JSON.stringify({ env: { HTTPS_PROXY: "http://127.0.0.1:3456" } }));
  const table = new LaunchRouteTable({
    claude: { label: "TeamClaude MITM", settingsFile: path },
    codex: { label: "codex-lb", modelProvider: "codex-lb" },
  });
  assert.deepEqual(table.report(), {
    claude: { route: "configured", label: "TeamClaude MITM" },
    codex: { route: "configured", label: "codex-lb" },
    muse: { route: "none" }, gemini: { route: "none" },
  });
  assert.deepEqual(table.launchArgs("claude"), { accepted: true, flags: ["--settings", path] });
  assert.deepEqual(table.launchArgs("codex"), { accepted: true, flags: ["-c", "model_provider='codex-lb'"] });
  rmSync(directory, { recursive: true, force: true });
});

void test("an invalid settings file holding a sentinel never surfaces it, nor the path or label", () => {
  const directory = scratchDirectory();
  const path = settingsFile(directory, `route-${SENTINEL}.json`, `{"env": {"ANTHROPIC_API_KEY": "${SENTINEL}", `);
  const table = new LaunchRouteTable({ claude: { label: "secret label", settingsFile: path } });
  const surfaced = JSON.stringify([table.report(), table.launchArgs("claude")]);
  assert.equal(surfaced.includes(SENTINEL), false);
  assert.equal(surfaced.includes("secret label"), false);
  assert.match(surfaced, /route-target-invalid/u);
  rmSync(directory, { recursive: true, force: true });
});
