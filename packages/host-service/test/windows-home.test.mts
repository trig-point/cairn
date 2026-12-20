import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";
import { createWindowsTaskServiceManager, type ServiceSpec } from "../src/index.ts";

const windowsHome = win32.join("C:\\", "Users", "tester");

function spec(environment: Readonly<Record<string, string>>): ServiceSpec {
  return {
    target: { kind: "windows-task", taskName: "test.cairn.home" },
    program: "C:\\node\\node.exe",
    arguments: [],
    workingDirectory: "C:\\cairn",
    environment,
    agentCommands: [],
    run: { kind: "always" },
  };
}

async function renderedLauncher(environment: Readonly<Record<string, string>>): Promise<string> {
  let launcher: string | undefined;
  const manager = createWindowsTaskServiceManager({
    platform: "win32",
    launcherDirectory: "C:\\launchers",
    runTool(_executable, argumentList) {
      const encoded = argumentList.at(-1);
      assert.ok(encoded);
      const script = readFileSync(encoded, "utf8").replace(/^\uFEFF/u, "");
      const launcherBytes = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
      assert.ok(launcherBytes);
      launcher = Buffer.from(launcherBytes, "base64").toString("utf8");
      return Promise.resolve({ exitCode: 0, stdout: 'cairn-task-result:{"status":"exists"}', stderr: "" });
    },
  });
  const result = await manager.register(spec(environment));
  assert.equal(result.outcome, "refused");
  assert.ok(launcher);
  return launcher;
}

void test("Windows launcher normalizes a supplied home and writes equal HOME and USERPROFILE", async () => {
  for (const environment of [
    { HOME: windowsHome },
    { USERPROFILE: windowsHome },
    { HOME: ["C:", "Users", "tester"].join("/") },
    { HOME: `${windowsHome}\\.`, USERPROFILE: windowsHome },
  ]) {
    const launcher = await renderedLauncher(environment);
    assert.ok(launcher.includes(`$env:HOME = '${windowsHome}'\r\n$env:USERPROFILE = '${windowsHome}'`));
  }
  const omitted = await renderedLauncher({});
  assert.equal(omitted.includes("$env:HOME"), false);
  assert.equal(omitted.includes("$env:USERPROFILE"), false);
});
