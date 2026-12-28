import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { planHostConfig } from "../src/host-install-config.ts";
import { planMemberConfig } from "../src/member-install-config.ts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";

for (const role of ["host", "member"] as const) {
  for (const layout of role === "host" ? ["npm", "missing"] as const : ["npm", "hoisted", "legacy", "npm-codex", "hoisted-codex", "legacy-codex", "native", "missing", "directory"] as const) {
    void test(`Windows ${role} config resolves the ${layout} Codex layout`, async (context) => {
      const fixture = await memberFixture();
      context.after(fixture.close);
      const tools = join(fixture.root, "npm");
      await mkdir(tools);
      await writeFile(join(tools, "codex.cmd"), '@node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
      const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc`;
      const executableDirectory = layout.endsWith("-codex") ? "codex" : "bin";
      const native = layout === "native" || layout === "directory" ? join(tools, "codex.exe")
        : layout.startsWith("hoisted") ? join(tools, "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", triple, executableDirectory, "codex.exe")
        : layout.startsWith("legacy") ? join(tools, "node_modules", "@openai", "codex", "vendor", triple, executableDirectory, "codex.exe")
        : join(tools, "node_modules", "@openai", "codex", "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", triple, executableDirectory, "codex.exe");
      if (layout === "directory") await mkdir(native);
      else if (layout !== "missing") {
        await mkdir(dirname(native), { recursive: true });
        await writeFile(native, "fake native executable");
      }
      const resolveCli = (command: string) => Promise.resolve({ found: true as const, command, directory: tools });
      const warnings: string[] = [];
      const options = { ...fixture.context, ...fixture.context.member!, platform: "win32" as const,
        servicePrefix: "cairn.", manager: fixture.launchctl.manager, resolveCli, warn: (line: string) => { warnings.push(line); } };
      const problems: string[] = [];
      const domain = ["example", "test"].join(".");
      const planned = role === "member" ? await planMemberConfig(memberRequest, options, problems)
        : await planHostConfig({ role: "host", nodeId: "host", overwrite: false, browserOrigin: `https://browser.${domain}`,
          uplinkHostname: `uplink.${domain}`, reviewResearchHost: "host", corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git` },
        { ...fixture.context, platform: "win32", servicePrefix: "cairn.", resolveCli, warn: options.warn },
        resolveHostInstallPaths(options.environment, "host"), problems);
      if (layout === "missing" || layout === "directory") {
        assert.deepEqual(problems, []);
        assert.match(warnings.join("; "), /connector\.transcript\.codexExecutablePath/u);
        assert.equal(planned?.config.connector?.transcript?.codexExecutablePath, undefined);
      } else {
        assert.deepEqual(problems, []);
        assert.equal(planned?.config.connector?.transcript?.codexExecutablePath, native);
      }
    });
  }
}

// chmod cannot make a directory unreadable on Windows, so a deny entry on the access list does it.

void test("Windows keeps a configured native path and reader settings, and resolves again after reset", async (context) => {
  const { setWindowsCodexPath } = await import("../src/windows-codex-config.ts");
  const { buildMemberInstallConfig } = await import("@cairn/contract/install-config");
  const fixture = await memberFixture();
  context.after(fixture.close);
  const native = join(fixture.root, "codex.exe");
  await writeFile(native, "fake native executable");
  const config = buildMemberInstallConfig({ nodeId: "member", uplinkUrl: memberRequest.uplinkUrl!,
    environment: fixture.context.environment, repositoryRoot: fixture.context.repositoryRoot, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  assert.ok(config.connector);
  config.connector.transcript = { codexExecutablePath: native, codexHome: join(fixture.root, "custom-codex-home") };
  const problems: string[] = [];
  await setWindowsCodexPath(config, "win32", () => { assert.fail("a configured path needs no shim lookup"); }, problems);
  assert.deepEqual(problems, []);
  assert.equal(config.connector.transcript.codexExecutablePath, native);
  assert.equal(config.connector.transcript.codexHome, join(fixture.root, "custom-codex-home"));
  delete config.connector.transcript.codexExecutablePath;
  await setWindowsCodexPath(config, "win32", (command) => Promise.resolve({ found: true, command, directory: fixture.root }), problems);
  assert.deepEqual(problems, []);
  assert.equal(config.connector.transcript.codexExecutablePath, native);
  assert.equal(config.connector.transcript.codexHome, join(fixture.root, "custom-codex-home"));
});

void test("a saved codex.exe that is gone stops Windows only where Codex is still here or its lookup failed", async (context) => {
  const { setWindowsCodexPath } = await import("../src/windows-codex-config.ts");
  const { buildMemberInstallConfig } = await import("@cairn/contract/install-config");
  const fixture = await memberFixture();
  context.after(fixture.close);
  const gone = join(fixture.root, "gone", "codex.exe");
  const refusal = ["connector.transcript.codexExecutablePath must name an existing codex.exe"];
  for (const [answer, expected] of [
    [{ found: false, absent: true, detail: "not installed" }, []],
    [{ found: false, deselected: true, detail: "Not selected" }, []],
    [{ found: false, detail: "shell failed" }, refusal],
    [{ found: true, directory: fixture.root }, refusal],
  ] as const) {
    const config = buildMemberInstallConfig({ nodeId: "member", uplinkUrl: memberRequest.uplinkUrl!,
      environment: fixture.context.environment, repositoryRoot: fixture.context.repositoryRoot, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
    config.connector!.transcript = { codexExecutablePath: gone };
    const problems: string[] = [];
    await setWindowsCodexPath(config, "win32", (command) => Promise.resolve({ command, ...answer }), problems);
    assert.deepEqual([problems, config.connector!.transcript.codexExecutablePath], [expected, gone]);
  }
});
