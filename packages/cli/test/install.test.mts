import { installPhases } from "../src/install-progress.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { assertPrivateFixture, privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { spawnCairnBin as spawnSync } from "./support/installation-home-guard.mts";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { loadConfig, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { buildMemberInstallConfig, HOST_INSTALL_SERVICE_PREFIX, InstallInputError } from "@cairn/contract/install-config";
import { parseInstallArguments, UsageError } from "../src/cli-main.ts";
import { INSTALL_OPTIONS } from "../src/install-command.ts";
import { runInstall, type InstallContext, type InstallRequest } from "./support/isolated-install-commands.mts";
import { prepareHostFixture, fixtureInstallPlatform, fixtureCliResolver, treeBytes } from "./host-install-fixture.mts";
import { windowsMember } from "./support/windows-member-fixture.mts";
import { windowsHostConfig } from "../src/windows-host-config.ts";
import { checkWindowsInstallerToken } from "../src/windows-host-principal.ts";

const PINNED_NODE = "22.23.4";
// Assembled from parts so the config guard reads no deployment hostname in this file.
const TEST_DOMAIN = ["example", "test"].join(".");
const HOST_ORIGIN = `https://cairn.${TEST_DOMAIN}`;
const MEMBER_UPLINK = `wss://uplink.${TEST_DOMAIN}/connector`;
const STATE_FEED_SOCKET_NAME = ["herdr", "sock"].join(".");
const CLIENT_SOCKET_NAME = ["herdr-client", "sock"].join(".");
// Windows sandboxes inherit the private ACL, saving a PowerShell start per sandbox. The long spelling matters: install
// replaces HOME with its real path but keeps the XDG roots as given, so an 8.3 temp folder splits them (CAI-6407).
const windowsSandboxParent = process.platform === "win32" ? await privateTempDirectory(join(realpathSync.native(tmpdir()), "cairn-install-")) : undefined;
if (windowsSandboxParent !== undefined) test.after(() => rm(windowsSandboxParent, { recursive: true, force: true }));
type Sandbox = Readonly<{
  root: string;
  home: string;
  configHome: string;
  stateHome: string;
  configPath: string;
  context: InstallContext;
  loadedServices: Set<string>;
  output: string[];
  warnings: string[];
}>;
async function withSandbox(
  body: (sandbox: Sandbox) => Promise<void>,
  overrides: Partial<InstallContext> = {},
  directoryNames: Readonly<{ config: string; state: string }> = { config: "config", state: "state" },
): Promise<void> {
  const root = await (windowsSandboxParent === undefined ? privateTempDirectory(join(tmpdir(), "cairn-install-")) : mkdtemp(join(windowsSandboxParent, "trial-")));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), `${PINNED_NODE}\n`);
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const configHome = join(home, directoryNames.config);
    const stateHome = join(home, directoryNames.state);
    const originalContext: InstallContext = {
      environment: { HOME: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome, PATH: "" },
      platform: fixtureInstallPlatform,
      repositoryRoot,
      runningNodeVersion: `v${PINNED_NODE}`,
      docker: ABSENT_DOCKER,
      ...overrides,
    };
    const hostFixture = await prepareHostFixture(originalContext);
    const baseContext = prepareMemberPorts(hostFixture.context, hostFixture.launchctl.manager);
    const windows = baseContext.platform === "win32" ? await windowsMember({ root, context: baseContext }) : undefined;
    const context = windows === undefined ? baseContext : { ...windows.context,
      member: { ...windows.context.member, manager: hostFixture.launchctl.manager } };
    await body({ root, home, configHome, stateHome, configPath: join(configHome, "cairn", "config.json"), context,
      loadedServices: hostFixture.launchctl.loaded, output: hostFixture.output, warnings: hostFixture.warnings });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
function prepareMemberPorts(context: InstallContext, manager: NonNullable<NonNullable<InstallContext["member"]>["manager"]>): InstallContext {
  const publicKey = `ssh-ed25519 ${Buffer.from("runtime-public-half").toString("base64")}`;
  return { ...context, member: { manager, resolveCli: fixtureCliResolver,
    preflight: () => Promise.resolve(true),
    admission: (inputs) => Promise.resolve({ kind: "admitted", nodeId: inputs.nodeId }),
    keyRunner: async (argumentsList) => {
      if (argumentsList[0] === "-y") return { exitCode: 0, stdout: `${publicKey}\n` };
      const destination = argumentsList[argumentsList.indexOf("-f") + 1]!;
      const comment = argumentsList[argumentsList.indexOf("-C") + 1]!;
      await writeFile(destination, "runtime-test-private-half\n", { mode: 0o600 });
      await writeFile(`${destination}.pub`, `${publicKey} ${comment}\n`, { mode: 0o600 });
      return { exitCode: 0, stdout: "" };
    }, ...context.member,
  } };
}

function hostRequest(overrides: Partial<Extract<InstallRequest, { role: "host" }>> = {}): InstallRequest {
  return { role: "host", nodeId: "host-node", browserOrigin: HOST_ORIGIN, tunnelName: "cairn", uplinkHostname: `uplink.${TEST_DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "chosen-node", overwrite: false, ...overrides };
}

function memberRequest(overrides: Partial<Extract<InstallRequest, { role: "member" }>> = {}): InstallRequest {
  return { role: "member", nodeId: "member-node", uplinkUrl: MEMBER_UPLINK, reviewResearchHost: "chosen-node", overwrite: false, ...overrides };
}

async function loadWritten(sandbox: Sandbox): Promise<Awaited<ReturnType<typeof loadConfig>>> {
  const warnings: string[] = [];
  const config = await loadConfig({ configPath: sandbox.configPath, onWarning: (message) => warnings.push(message) });
  assert.deepEqual(warnings, []);
  return config;
}

void test("a host install writes a config the schema loads, serving the sidecar and the fleet uplink", async () => {
  await withSandbox(async (sandbox) => {
    const outcome = await runInstall(hostRequest(), sandbox.context);
    assert.equal(outcome.status, "written");
    const config = await loadWritten(sandbox);
    assert.equal(config.daemon.nodeId, "host-node");
    assert.deepEqual(config.sidecar.allowedOrigins, [HOST_ORIGIN]);
    assert.deepEqual(config.sidecar.fleet?.machines, [{ nodeId: "host-node", credentialPath: join(sandbox.stateHome, "cairn", "credentials", "host-node.json") }]);
    assert.equal(config.tunnel.name, "cairn");
    assert.equal(config.connector?.uplink.url, "ws://127.0.0.1:8422/connector");
    assert.equal(config.sidecar.authToken.isConfigured(), true);
  });
});

void test("a member install writes a config the schema loads, with its connector dialing the host", async () => {
  await withSandbox(async (sandbox) => {
    const outcome = await runInstall(memberRequest(), sandbox.context);
    assert.equal(outcome.status, "written");
    const config = await loadWritten(sandbox);
    assert.equal(config.daemon.nodeId, "member-node");
    assert.equal(config.connector?.uplink.url, MEMBER_UPLINK);
    assert.equal(config.connector?.uplink.credentialPath, join(sandbox.stateHome, "cairn", "credentials", "member-node.json"));
    assert.equal(config.connector?.paths.stateRoot, join(sandbox.stateHome, "cairn", "connector"));
    assert.equal(config.sidecar.fleet, undefined);
    assert.deepEqual([...sandbox.loadedServices].sort(), ["cairn.connector", "cairn.herdr"]);
    const connector = config.connector;
    assert.ok(connector);
    await assertPrivateFixture(connector.uplink.credentialPath, "file");
    assert.equal(sandbox.output.some((line) => line.startsWith("admitted:")), true);
  });
});

void test("the written config is owner-only and its directory is owner-only", async () => {
  await withSandbox(async (sandbox) => {
    await runInstall(hostRequest(), sandbox.context);
    await assertPrivateFixture(sandbox.configPath, "file");
    await assertPrivateFixture(join(sandbox.configHome, "cairn"), "directory");
  });
});

void test("a schema-invalid existing config is refused even with --overwrite", async () => {
  await withSandbox(async (sandbox) => {
    await mkdir(join(sandbox.configHome, "cairn"), { recursive: true });
    const previous = '{"previous": true}\n';
    await writeFile(sandbox.configPath, previous, { mode: 0o600 });
    for (const overwrite of [false, true]) {
      const outcome = await runInstall(memberRequest({ overwrite }), sandbox.context);
      assert.equal(outcome.status, "refused");
      assert.match(outcome.status === "refused" ? outcome.reason : "", /schema-invalid/u);
      assert.equal(await readFile(sandbox.configPath, "utf8"), previous);
    }
  });
});

void test("valid same-identity member config adoption needs --overwrite", async () => {
  await withSandbox(async (sandbox) => {
    const input = buildMemberInstallConfig({ nodeId: "member-node", uplinkUrl: MEMBER_UPLINK,
      environment: sandbox.context.environment, repositoryRoot: sandbox.context.repositoryRoot,
      nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
    await mkdir(join(sandbox.configHome, "cairn"), { recursive: true, mode: 0o700 });
    const previous = JSON.stringify(sandbox.context.platform === "win32" ? windowsHostConfig(input, join(sandbox.configHome, "herdr"), `${HOST_INSTALL_SERVICE_PREFIX}connector`) : input);
    await writeFile(sandbox.configPath, previous, { mode: 0o600 });
    assert.equal((await runInstall(memberRequest(), sandbox.context)).status, "refused");
    assert.equal(await readFile(sandbox.configPath, "utf8"), previous);
    assert.equal((await runInstall(memberRequest({ overwrite: true }), sandbox.context)).status, "written");
    assert.equal((await loadWritten(sandbox)).daemon.nodeId, "member-node");
  });
});

void test("a Node version other than the pin is refused before anything is written, naming both versions", async () => {
  await withSandbox(
    async (sandbox) => {
      const outcome = await runInstall(hostRequest(), sandbox.context);
      assert.equal(outcome.status, "refused");
      const reason = outcome.status === "refused" ? outcome.reason : "";
      assert.match(reason, /26\.0\.0/u);
      assert.match(reason, /22\.23\.4/u);
      assert.equal(existsSync(sandbox.configHome), false, "the install must not even create the config directory");
    },
    { runningNodeVersion: "v26.0.0" },
  );
});

void test("a write that fails part way leaves no config file and no temporary file", async () => {
  const failingWrite: ConfigWriteOperations = {
    ...nodeConfigWriteOperations,
    async writeNewFile(filePath, text) {
      await writeFile(filePath, text.slice(0, Math.floor(text.length / 2)), { mode: 0o600 });
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  };
  const failingCommit: ConfigWriteOperations = {
    ...nodeConfigWriteOperations,
    commitWithoutReplacing() {
      return Promise.reject(Object.assign(new Error("input/output error"), { code: "EIO" }));
    },
  };
  for (const writeOperations of [failingWrite, failingCommit]) {
    await withSandbox(
      async (sandbox) => {
        await assert.rejects(writeConfigFileAtomically(sandbox.configPath, "{}\n", { replaceExisting: false }, writeOperations));
        assert.deepEqual(await readdir(join(sandbox.configHome, "cairn")), []);
      },
      { writeOperations },
    );
  }
});

void test("partial credential publication returns a refusal and leaves no credential or config", async () => {
  const writeOperations: ConfigWriteOperations = { ...nodeConfigWriteOperations,
    async writeNewFile(filePath, text) {
      await writeFile(filePath, text.slice(0, Math.floor(text.length / 2)), { mode: 0o600 });
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  };
  await withSandbox(async (sandbox) => {
    assert.equal((await runInstall(memberRequest(), sandbox.context)).status, "refused");
    assert.equal(existsSync(sandbox.configPath), false);
    assert.deepEqual(await readdir(join(sandbox.stateHome, "cairn", "credentials")), []);
  }, { writeOperations });
});

void test("a failed replacement leaves the previous config in place", async () => {
  const failingReplace: ConfigWriteOperations = {
    ...nodeConfigWriteOperations,
    commitReplacing() {
      return Promise.reject(Object.assign(new Error("input/output error"), { code: "EIO" }));
    },
  };
  await withSandbox(
    async (sandbox) => {
      await mkdir(join(sandbox.configHome, "cairn"), { recursive: true });
      await writeFile(sandbox.configPath, "{}");
      await assert.rejects(writeConfigFileAtomically(sandbox.configPath, "{\"replacement\":true}\n", { replaceExisting: true }, failingReplace));
      assert.deepEqual(await readdir(join(sandbox.configHome, "cairn")), ["config.json"]);
      assert.equal(await readFile(sandbox.configPath, "utf8"), "{}");
    },
    { writeOperations: failingReplace },
  );
});

const nodeIdArbitrary = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/u);
const directoryNameArbitrary = fc.stringMatching(/^[A-Za-z0-9 %#?_-]{1,12}$/u).filter(
  (name) => name.trim() === name && name !== "." && name !== ".."
    && (process.platform !== "win32" || (!name.includes("?") && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(name))),
);
const hostLabelArbitrary = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/u).filter((label) => URL.canParse(`https://${label}.${TEST_DOMAIN}`));
const portSuffixArbitrary = fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined });
const installInputArbitrary = fc.oneof(
  fc.record({
    role: fc.constant("host" as const),
    nodeId: nodeIdArbitrary,
    label: hostLabelArbitrary,
    port: portSuffixArbitrary,
    tunnelName: nodeIdArbitrary,
  }),
  fc.record({
    role: fc.constant("member" as const),
    nodeId: nodeIdArbitrary,
    label: hostLabelArbitrary,
    port: portSuffixArbitrary,
  }),
);

void test("property: for any valid install inputs, the written config loads through the schema with the same values", async () => {
  await fc.assert(
    fc.asyncProperty(installInputArbitrary, directoryNameArbitrary, directoryNameArbitrary, async (input, configName, stateName) => {
      fc.pre(configName !== stateName && configName !== "home" && stateName !== "home" && configName !== "repository" && stateName !== "repository");
      const authority = `${input.label}.${TEST_DOMAIN}${input.port === undefined ? "" : `:${input.port}`}`;
      await withSandbox(
        async (sandbox) => {
          const request: InstallRequest =
            input.role === "host"
              ? { ...hostRequest(), role: "host", nodeId: input.nodeId, browserOrigin: `https://${authority}`, tunnelName: input.tunnelName, overwrite: false }
              : memberRequest({ nodeId: input.nodeId, uplinkUrl: `wss://${authority}/connector` });
          assert.equal((await runInstall(request, sandbox.context)).status, "written");
          const config = await loadWritten(sandbox);

          assert.equal(config.daemon.nodeId, input.nodeId);
          assert.equal(decodeSocketUrl(config.daemon.stateFeedUrl), join(sandbox.configHome, "herdr", STATE_FEED_SOCKET_NAME));
          assert.equal(config.paths.sessionRoot, join(sandbox.stateHome, "cairn", "sessions"));
          assert.equal(config.paths.corpusRoot, join(sandbox.stateHome, "cairn", "corpus"));
          assert.equal(config.paths.spawnRoot, sandbox.home);
          if (request.role === "host") {
            assert.deepEqual(config.sidecar.allowedOrigins, [new URL(request.browserOrigin!).origin]);
            assert.equal(config.tunnel.name, request.tunnelName);
            assert.equal(config.connector?.uplink.url, "ws://127.0.0.1:8422/connector");
          } else {
            assert.equal(config.connector?.uplink.url, new URL(request.uplinkUrl!).href);
            assert.equal(
              config.connector?.uplink.credentialPath,
              join(sandbox.stateHome, "cairn", "credentials", `${input.nodeId}.json`),
            );
            assert.equal(
              decodeSocketUrl(config.connector?.daemon.clientSocketUrl ?? ""),
              join(sandbox.configHome, "herdr", CLIENT_SOCKET_NAME),
            );
          }
        },
        {},
        { config: configName, state: stateName },
      );
    }),
    { numRuns: 20 },
  );
});

// Decoded the way the herdr client decodes a socket URL, written out here rather than imported.
function decodeSocketUrl(socketUrl: string): string {
  const parsed = new URL(socketUrl);
  assert.equal(parsed.protocol, "unix:");
  const path = decodeURIComponent(parsed.pathname);
  if (process.platform !== "win32") return path;
  assert.ok(path.startsWith("//./pipe/"));
  return normalize(path.slice("//./pipe/".length));
}

void test("argument parsing requires a role and refuses an option that belongs to the other role", () => {
  assert.throws(() => parseInstallArguments(["install"], "node"), UsageError);
  assert.throws(() => parseInstallArguments(["install", "--role", "hub"], "node"), UsageError);
  assert.throws(() => parseInstallArguments(["uninstall"], "node"), UsageError);
  assert.deepEqual(parseInstallArguments(["install", "--role", "host"], "node"), { role: "host", nodeId: "node", overwrite: false, nodeIdDefaulted: true });
  assert.deepEqual(parseInstallArguments(["install", "--role", "member"], "node"), { role: "member", overwrite: false });
  assert.deepEqual(parseInstallArguments(["install", "--role", "host", "--model-gateway"], "node"), {
    role: "host", nodeId: "node", overwrite: false, modelGateway: true, nodeIdDefaulted: true,
  });
  assert.deepEqual(parseInstallArguments(["install", "--role", "member", "--model-gateway"], "node"), {
    role: "member", overwrite: false, modelGateway: true,
  });
  assert.throws(
    () => parseInstallArguments(["install", "--role", "host", "--browser-origin", HOST_ORIGIN, "--uplink-url", MEMBER_UPLINK], "node"),
    /member option/u,
  );
  assert.throws(
    () => parseInstallArguments(["install", "--role", "member", "--uplink-url", MEMBER_UPLINK, "--tunnel-name", "cairn"], "node"),
    /host options/u,
  );
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--agent-credentials", "x"], "node"), UsageError);
  assert.deepEqual(parseInstallArguments(["install", "--role", "member", "--uplink-url", MEMBER_UPLINK], "this-host"), {
    role: "member",
    uplinkUrl: MEMBER_UPLINK,
    overwrite: false,
  });
  const scheduledReviewFlag = "scheduled-review-repository" satisfies keyof typeof INSTALL_OPTIONS;
  assert.deepEqual(parseInstallArguments(["install", "--role", "member", `--${scheduledReviewFlag}`, "example-owner/example-repo"], "node"), {
    role: "member", overwrite: false, scheduledReviewRepository: "example-owner/example-repo",
  });
  assert.deepEqual(
    parseInstallArguments(["install", "--role", "host", "--browser-origin", HOST_ORIGIN, "--node-id", "named", "--overwrite"], "this-host"),
    { role: "host", nodeId: "named", browserOrigin: HOST_ORIGIN, overwrite: true },
  );
});

// Test contract corrected because: CAI-2562 makes the gateway a fleet choice, so a host runs the balancers only when it names itself as the gateway machine.
void test("a missing Docker engine refuses the gateway option before writing or creating containers", async () => {
  await withSandbox(async (sandbox) => {
    const timings: string[] = [];
    const dockerCalls: Array<readonly string[]> = [];
    const clock = new SteppedAdmissionClock();
    const progress: string[] = [];
    const before = await treeBytes(sandbox.root);
    const outcome = await runInstall(hostRequest({ modelGatewayMachine: "host-node", relayHostname: `relay.${TEST_DOMAIN}` }), {
      ...sandbox.context, phases: installPhases("install", line => timings.push(line)), host: { ...sandbox.context.host, clock },
      progress: { isTerminal: true, write: text => { progress.push(text); } },
      docker: {
        run: (argumentsList) => {
          dockerCalls.push([...argumentsList]);
          clock.step(3_000);
          return Promise.resolve({ exitCode: 1, stdout: "" });
        },
        hostPath: (path) => Promise.resolve(path),
      },
    });

    assert.equal(outcome.status, "refused");
    assert.equal(outcome.status === "refused" ? outcome.reason : "", "Docker is missing or unreachable.");
    assert.ok(timings.some(line => line.includes("exit=failed") && line.endsWith("checking docker")), timings.join("\n"));
    assert.match(progress.join(""), /checking docker \(3s\)/u);
    assert.deepEqual(dockerCalls, [["info", "--format", "{{.ServerVersion}}"]]);
    assert.equal(clock.pendingTimers(), 0);
    const settled = progress.join("");
    clock.step(3_000);
    assert.equal(progress.join(""), settled);
    assert.deepEqual(await treeBytes(sandbox.root), before);
  });
});

void test("an input the schema cannot carry is refused before anything is written", async () => {
  await withSandbox(async (sandbox) => {
    const before = await treeBytes(sandbox.root);
    await assert.rejects(runInstall(hostRequest({ browserOrigin: `${HOST_ORIGIN}/path` }), sandbox.context), /origin only/u);
    const uplinkUrl = `https://uplink.${TEST_DOMAIN}`;
    const outcome = await runInstall(memberRequest({ uplinkUrl }), sandbox.context);
    assert.equal(outcome.status, "refused");
    assert.match(outcome.status === "refused" ? outcome.reason : "", /ws or wss/u);
    assert.equal(JSON.stringify(outcome).includes(uplinkUrl), false);
    assert.equal([...sandbox.output, ...sandbox.warnings].some((line) => line.includes(uplinkUrl)), false);
    await assert.rejects(runInstall(memberRequest({ nodeId: " spaced" }), sandbox.context), (error: unknown) => {
      assert.ok(error instanceof InstallInputError);
      assert.match(error.message, /member.*node.*id/iu);
      assert.match(error.message, /alphanumeric|character|letter|digit/iu);
      assert.equal(error.message.includes(" spaced"), false);
      return true;
    });
    assert.equal(existsSync(sandbox.configHome), false);
    assert.equal(JSON.stringify(await treeBytes(sandbox.root)) === JSON.stringify(before), true, "invalid input changed the file tree");
  });
});

void test("the cairn entry point reports platform-specific first-run member refusals without writes", async () => {
  // An elevated Windows runner refuses at the installer token check before the flags are read (CAI-6407).
  const elevated = process.platform === "win32" && await checkWindowsInstallerToken() !== undefined;
  const refusalLines = (stderr: string) => stderr.split(/\r?\n/u).filter((line) => line.startsWith("cairn: herdr-principal-refused"));
  const elevatedRefusal = ["cairn: herdr-principal-refused: elevated administrator installer cannot verify Limited task pipe access; rerun from a non-elevated shell"];
  await withSandbox((sandbox) => {
    const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
    const environment = { ...process.env, HOME: sandbox.home, XDG_CONFIG_HOME: sandbox.configHome, XDG_STATE_HOME: sandbox.stateHome,
      ...(process.platform === "win32" ? { USERPROFILE: sandbox.home } : {}) };
    const usage = spawnSync(process.execPath, [binPath, "install"], { env: environment, encoding: "utf8", windowsHide: true });
    assert.equal(usage.status, 2, usage.stderr);
    assert.match(usage.stderr, /--role is required/u);

    const install = spawnSync(process.execPath, [binPath, "install", "--role", "member", "--uplink-url", MEMBER_UPLINK, "--node-id", "spawned"], {
      env: environment,
      encoding: "utf8",
      windowsHide: true,
    });
    const platformRefusal = `${process.platform} member installation is unqualified; refused before writing`;
    const qualified = process.platform === "darwin" || process.platform === "win32" || process.platform === "linux";
    assert.equal(install.status, qualified && !elevated ? 2 : 1, install.stderr);
    if (elevated) assert.deepEqual(refusalLines(install.stderr), elevatedRefusal, install.stderr);
    else if (qualified) assert.match(install.stderr, /--review-research-host/u);
    else assert.deepEqual(install.stderr.split(/\r?\n/u).filter((line) => line.startsWith("cairn:")), [`cairn: ${platformRefusal}`]);
    assert.equal(existsSync(sandbox.configHome), false);
    assert.equal(existsSync(sandbox.stateHome), false);
    const preflight = spawnSync(process.execPath, [binPath, "install", "--role", "member", "--uplink-url", MEMBER_UPLINK,
      "--node-id", "spawned", "--review-research-host", "chosen-node", "--herdr", join(sandbox.root, "missing-herdr")], {
      env: environment, encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(preflight.status, 1, preflight.stderr);
    if (elevated) assert.deepEqual(refusalLines(preflight.stderr), elevatedRefusal, preflight.stderr);
    else if (qualified) assert.match(preflight.stderr, /member-herdr-program-invalid/u);
    else assert.deepEqual(preflight.stderr.split(/\r?\n/u).filter((line) => line.startsWith("cairn:")), [`cairn: ${platformRefusal}`]);
    assert.equal(existsSync(sandbox.configHome), false);
    assert.equal(existsSync(sandbox.stateHome), false);
    return Promise.resolve();
  });
});

void test("an uplink URL carrying a query string or a fragment is refused before anything is written, without echoing it", async () => {
  const secret = "uplink-secret-value";
  for (const uplinkUrl of [`${MEMBER_UPLINK}?access_token=${secret}`, `${MEMBER_UPLINK}#${secret}`]) {
    await withSandbox(async (sandbox) => {
      const before = await treeBytes(sandbox.root);
      const outcome = await runInstall(memberRequest({ uplinkUrl }), sandbox.context);
      assert.equal(existsSync(sandbox.configPath), false, "invalid endpoint published a config");
      assert.equal(outcome.status, "refused");
      const reason = outcome.status === "refused" ? outcome.reason : "";
      assert.match(reason, /--uplink-url/u);
      assert.match(reason, /query.*fragment/u);
      assert.match(reason, /subprotocol/u);
      for (const forbidden of [secret, uplinkUrl]) {
        assert.equal(JSON.stringify(outcome).includes(forbidden), false, "refusal exposed rejected endpoint data");
        assert.equal([...sandbox.output, ...sandbox.warnings].some((line) => line.includes(forbidden)), false, "output exposed rejected endpoint data");
      }
      assert.equal(JSON.stringify(await treeBytes(sandbox.root)) === JSON.stringify(before), true, "invalid endpoint changed the file tree");
    });
  }
});
