import assert from "node:assert/strict";
import { spawnCairnBin as spawnSync } from "./support/installation-home-guard.mts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

void test("unknown command diagnostics conceal the command and every argument", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-bin-privacy-"));
  const environment = { ...process.env, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  await mkdir(environment.HOME);
  try {
  const command = randomBytes(32).toString("base64url");
  const argument = randomBytes(32).toString("base64url");
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), command, argument], { encoding: "utf8", env: environment, windowsHide: true });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /unknown command/u);
  assert.equal(`${run.stdout}${run.stderr}`.includes(command), false);
  assert.equal(`${run.stdout}${run.stderr}`.includes(argument), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("the agent report command is silent", () => {
  const home = join(tmpdir(), randomBytes(16).toString("hex"));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "agent", "report"],
    { encoding: "utf8", env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home }, input: "{" });
  assert.deepEqual([run.status, run.stdout], [0, ""]);
});
