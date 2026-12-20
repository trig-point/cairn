import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WINDOWS_ADD_TYPE_PRELUDE } from "@cairn/host-service";
import { exposeToolDirectory } from "../src/setup-tool-platform.ts";
import { TOOL_ENVIRONMENT_BROADCAST_SOURCE } from "../src/setup-tool-registry.ts";
import { createSetupToolRuntime } from "../src/setup-tool-runtime.ts";
import { checkSetupTool, createSetupToolSteps, installSetupTool } from "../src/setup-tools.ts";
import { SetupToolAnnouncementFailure, type SetupToolContext } from "../src/setup-tool-spec.ts";
import { OutsideCommandFailure } from "../src/outside-command.ts";
import { fakeToolPowerShell } from "./support/setup-tool-powershell.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

void test("a failed Windows announcement stays conflicting after registry lookup succeeds", { skip: process.platform === "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const home = await mkdtemp(join(tmpdir(), "setup-announcement-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const registry = join(home, "registry-path");
  const capture = join(home, "powershell.txt");
  const environment = await fakeToolPowerShell(home, { capture, script: `
    const fs=require('node:fs');
    const source=require('node:fs').readFileSync(process.argv.at(-1),'utf8');
    if(source.includes('Get-Command')) {
      const nonce=source.match(/[a-f0-9-]{36}/)[0];
      console.log(nonce+':'+(fs.existsSync(${JSON.stringify(registry)})?'C:\\\\tools\\\\cloudflared.cmd':'absent'));
    } else if(source.includes('CreateSubKey')) { fs.writeFileSync(${JSON.stringify(registry)},'C:\\\\tools'); console.log('present'); }
    else if(source.includes('SendMessageTimeout')) { console.error('Environment update could not be announced'); process.exitCode=1; }
    else if(source.includes('--version')) console.log('cloudflared version 2026.10.0');
    else throw new Error('Unexpected PowerShell command');
  ` });
  const local: SetupToolContext & { answers: Record<string, never> } = { platform: "win32", architecture: "x64", environment: { ...environment, LOCALAPPDATA: home }, signal: new AbortController().signal, answers: {} };
  const runtime = { ...createSetupToolRuntime(local), preflight: () => Promise.resolve(), install: () => exposeToolDirectory(local, "C:\\tools") };
  const step = createSetupToolSteps(() => ({ role: "host", agents: [] }), "x64", () => runtime)[1]!;
  assert.equal((await step.check(local, local.signal)).state, "absent");
  await assert.rejects(step.action(local, {}, local.signal), /Sign out and back in, then rerun setup/u);
  assert.equal((await checkSetupTool("cloudflared", local, runtime)).state, "done-and-ours");
  const after = await step.check(local, local.signal);
  assert.equal(after.state, "conflicting");
  assert.equal(after.reason, "powershell.exe failed (1). Sign out and back in, then rerun setup");
  assert.equal((await step.check({ ...local }, local.signal)).state, "done-and-ours");
  const diagnostic = new OutsideCommandFailure("PowerShell stopped at 300000 ms after 300000 ms.", "private/setup-commands.jsonl", new Error("private"));
  const wrapped = await installSetupTool("cloudflared", local, { ...runtime, resolve: () => Promise.resolve(undefined), install: () => Promise.reject(new SetupToolAnnouncementFailure(diagnostic)) });
  assert.equal(wrapped.reason, `${diagnostic.message} Sign out and back in, then rerun setup`);
});

void test("CAI-3814: the setup announcement carries the shared retry prelude and the registry file imports nothing", async () => {
  assert.ok(TOOL_ENVIRONMENT_BROADCAST_SOURCE.startsWith(WINDOWS_ADD_TYPE_PRELUDE));
  assert.doesNotMatch(await readFile(new URL("../src/setup-tool-registry.ts", import.meta.url), "utf8"), /^import /mu);
});
