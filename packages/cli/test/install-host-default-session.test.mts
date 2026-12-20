import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseInstallArguments } from "../src/cli-main.ts";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import { prepareHostFixture } from "./host-install-fixture.mts";

const DOMAIN = ["example", "test"].join(".");

async function firstInstall(session?: string) {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-default-session-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const context: InstallContext = { docker: ABSENT_DOCKER,
      platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    };
    const fixture = await prepareHostFixture(context);
    const request = parseInstallArguments([
      "install", "--role", "host", "--node-id", "host-node", "--browser-origin", `https://browser.${DOMAIN}`,
      "--uplink-hostname", `uplink.${DOMAIN}`, "--corpus-repository", `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`,
      "--review-research-host", "research-node", ...(session === undefined ? [] : ["--session", session]),
    ], "host-node");
    const outcome = await runInstall(request, fixture.context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.connector", "cairn.herdr", "cairn.sidecar"]);
    const paths = resolveHostInstallPaths(context.environment, "host-node");
    const configText = await readFile(paths.configPath, "utf8");
    const config = JSON.parse(configText, (_key, value: unknown) => typeof value === "string"
      ? value.replaceAll(root, "<fixture>").replaceAll(root.replaceAll("\\", "/"), "<fixture>") : value) as CairnConfigInput;
    const rawConfig = JSON.parse(configText) as CairnConfigInput;
    const herdrDefinition = await readFile(join(fixture.agents, "cairn.herdr.plist"), "utf8");
    return { config, rawConfig, paths, herdrDefinition };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function socketDirectory(value: string | undefined): string {
  assert.ok(value !== undefined);
  return dirname(fileURLToPath(`file://${new URL(value).pathname}`));
}

void test("omitting --session installs the unnamed herdr sockets", async () => {
  const { config, rawConfig, paths, herdrDefinition } = await firstInstall();
  assert.equal(Object.hasOwn(config.daemon, "session"), false);
  assert.equal(socketDirectory(rawConfig.daemon.stateFeedUrl), paths.herdr);
  assert.equal(socketDirectory(rawConfig.connector?.daemon.clientSocketUrl), paths.herdr);
  assert.equal(herdrDefinition.includes("<string>--session</string>"), false);
});

void test("a named --session retains its config, sockets and herdr argument", async () => {
  const { config, rawConfig, paths, herdrDefinition } = await firstInstall("named-session");
  assert.equal(config.daemon.session, "named-session");
  const expectedDirectory = join(paths.herdr, "sessions", "named-session");
  assert.equal(socketDirectory(rawConfig.daemon.stateFeedUrl), expectedDirectory);
  assert.equal(socketDirectory(rawConfig.connector?.daemon.clientSocketUrl), expectedDirectory);
  assert.ok(herdrDefinition.includes("<string>--session</string><string>named-session</string>"));
});
