import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKUP_GITHUB_SSH_HOST, loadConfig } from "@cairn/contract/config";
import { parseInstallArguments } from "../src/cli-main.ts";
import { runInstall, type InstallRequest } from "./support/isolated-install-commands.mts";
import { spawnCairnBin } from "./support/installation-home-guard.mts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const DOMAIN = ["example", "test"].join(".");
const PROBE = fileURLToPath(new URL("../../connector/test/support/bypass-hello-probe.mts", import.meta.url));

for (const role of ["host", "member"] as const) {

  for (const initial of [undefined, "--no-allow-bypass"]) {
    void test(`${role} install saves bypass (${String(initial)}) locally and applies rerun changes to connector hello`, async (testContext) => {
      const fixture = await memberFixture();
      try {
        const host = role === "host" ? await prepareHostFixture({ ...fixture.context, host: {
          keyRunner: fixture.keyRunner, windowsKeyCheck: () => Promise.resolve(undefined),
        } }) : undefined;
        const context = host?.context ?? fixture.context;
        const request: InstallRequest = role === "member" ? memberRequest : {
          role, nodeId: "host-node", overwrite: false, browserOrigin: `https://browser.${DOMAIN}`,
          uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node",
        };
        const launchctl = host?.launchctl ?? fixture.launchctl;
        const choices = initial === undefined
          ? [undefined, undefined, "--no-allow-bypass", undefined, "--allow-bypass"]
          : ["--no-allow-bypass", undefined, "--allow-bypass", undefined, "--no-allow-bypass"];
        const expected = initial === undefined ? [true, true, false, false, true] : [false, false, true, true, false];
        let hello: string | undefined;
        // The connector reads its config when the supervisor starts it, so the probe reads a copy taken then.
        const startedConfigPath = join(fixture.root, "connector-config-at-start.json");
        let connectorStarted = false;
        const afterRegister = async (name: string) => {
          if (name !== "cairn.connector") return;
          await copyFile(fixture.paths.configPath, startedConfigPath);
          connectorStarted = true;
        };
        launchctl.control.afterBootstrap = afterRegister;
        if (host === undefined && fixture.windows !== undefined) fixture.windows.control.afterRegister = afterRegister;
        // A probe run inside the supervisor call fails the install as a redacted refusal that hides why it failed (CAI-3105).
        const installThenProbe = async (installRequest: InstallRequest) => {
          connectorStarted = false;
          const outcome = await runInstall(installRequest, context);
          if (connectorStarted) {
            const child = spawnCairnBin(process.execPath, [PROBE, startedConfigPath], {
              encoding: "utf8", env: { ...process.env, ...context.environment }, timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
            });
            assert.equal(child.status, 0, `bypass probe status ${String(child.status)} signal ${String(child.signal)} error ${String(child.error)}: ${child.stderr}`);
            hello = child.stdout.trim();
          }
          return outcome;
        };
        for (const [index, flag] of choices.entries()) {
          await testContext.test(`${index === 0 ? "install" : "rerun"}: ${flag ?? "keep saved choice"}`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
            const parsed = parseInstallArguments(["install", "--role", role, ...(flag === undefined ? [] : [flag])], "host-node");
            const outcome = await installThenProbe({ ...request, ...(parsed.allowBypass === undefined ? {} : { allowBypass: parsed.allowBypass }) });
            if (role === "host") assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
            else assert.ok(outcome.status === "refused" && outcome.reason.includes("not admitted"));
            const config = await loadConfig({ configPath: fixture.paths.configPath });
            assert.equal(config.connector?.allowBypass, expected[index]);
            assert.equal(hello, expected[index] ? "allowed" : "not-allowed");
          });
        }
        const raw = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { allowBypass?: unknown } };
        if (initial === undefined) {
          await testContext.test("a saved config without a bypass choice keeps its earlier disabled default", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
            delete raw.connector.allowBypass;
            await writeFile(fixture.paths.configPath, JSON.stringify(raw));
            await installThenProbe(request);
            assert.equal((await loadConfig({ configPath: fixture.paths.configPath })).connector?.allowBypass, false);
            assert.equal(hello, "not-allowed");
          });
        }
        raw.connector.allowBypass = "true";
        const malformedConfig = Buffer.from(JSON.stringify(raw));
        await writeFile(fixture.paths.configPath, malformedConfig);
        const refused = await installThenProbe(request);
        assert.ok(refused.status === "refused");
        assert.match(refused.reason, role === "member" ? /member-config-invalid:/u : /invalid config/u);
        assert.deepEqual(await readFile(fixture.paths.configPath), malformedConfig);
      } finally { await fixture.close(); }
    });
  }
}
