import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { CONNECTOR_SUPERVISOR_EXECUTABLES, configSchema } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { createWindowsConfigWriteOperations, runWindowsServiceTool, withPowerShellScript, withSharedPowerShell } from "@cairn/host-service";
import { runCorpusCommand } from "../src/corpus-init.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { setupHostCorpusSteps } from "../src/setup-host-corpus.ts";
import { runSetupSteps } from "../src/setup-runner.ts";

void test("Windows corpus init keeps config and bootstrap records private without a supplied writer", {
  skip: process.platform !== "win32" ? "requires Windows ACLs" : false,
}, async () => withSharedPowerShell(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-corpus-acl-")));
  const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    for (const caller of ["corpus", "setup"] as const) {
      const home = join(root, caller);
      const repositoryRoot = join(home, "release");
      const environment = { HOME: home, USERPROFILE: home, PATH: process.env.PATH,
        XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
      const nodeId = "fixture-host";
      const paths = resolveHostInstallPaths(environment, nodeId);
      const domain = ["example", "test"].join(".");
      const config = buildHostInstallConfig({ nodeId, browserOrigin: `https://browser.${domain}`,
        uplinkHostname: `uplink.${domain}`, tunnelName: "fixture-tunnel", reviewResearchHostNodeId: "review-host",
        environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "fixture.connector" });
      const bundle = join(repositoryRoot, "packages", "mcp", "dist", "server.mjs");
      await mkdir(dirname(bundle), { recursive: true });
      await writeFile(bundle, "export {};\n");
      const writer = createWindowsConfigWriteOperations();
      for (const path of new Set([dirname(paths.configPath), dirname(paths.publisherConfigPath)])) await mkdir(path, { recursive: true });
      await writer.writeNewFile(paths.configPath, serializeConfig(config, paths.configPath));
      await writer.writeNewFile(paths.publisherConfigPath, JSON.stringify({ corpusHome: paths.corpusHome,
        fetchIntervalMinutes: 13, freshnessWindowMinutes: 37,
        canonical: { host: shortHostname(), authoringRoot: paths.authoringRoot } }));
      const output: string[] = [];
      const context = { environment, repositoryRoot, platform: "win32" as const, print: (line: string) => { output.push(line); } };
      await assertPrivateAcl(paths.configPath, caller);
      const exitCode = caller === "corpus" ? await runCorpusCommand(["init"], context)
        : (await runSetupSteps(setupHostCorpusSteps(context.print), { ...context, answers: { role: "host", nodeId } as SetupAnswers },
          { mode: "answers", print: context.print })).exitCode;
      assert.equal(exitCode, 0, output.join("\n"));
      assert.equal(configSchema.parse(JSON.parse(await readFile(paths.configPath, "utf8"))).corpus?.canonicalNodeId, nodeId);
      await assertPrivateAcl(paths.configPath, caller);
      await assertPrivateAcl(paths.corpusBootstrapPath, caller);
    }
  } finally {
    for (const [name, value] of Object.entries(previousHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}));

async function assertPrivateAcl(path: string, caller: string) {
  const result = await withPowerShellScript(
    `$ErrorActionPreference = 'Stop'
$acl = Get-Acl -LiteralPath '${path.replaceAll("'", "''")}'
@{ protected = $acl.AreAccessRulesProtected; inherited = @($acl.Access | Where-Object IsInherited).Count -gt 0 } | ConvertTo-Json -Compress`,
    args => runWindowsServiceTool(CONNECTOR_SUPERVISOR_EXECUTABLES.windowsTask, args),
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { protected: true, inherited: false }, `${caller}: ${path}`);
}
