import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import * as configModule from "../src/config.ts";
import test from "node:test";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import {
  configSchema,
  identityBearingConfigPaths,
  type CairnConfigInput,
} from "../src/config-schema.ts";
import {
  buildHostInstallConfig,
  expectedHostCompletion,
  gatewayListenerPorts,
  HOST_INSTALL_COMPLETION,
  HOST_INSTALL_MODES,
  HOST_INSTALL_SERVICE_PREFIX,
  hostInstallMode,
  LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER,
} from "../src/install-config.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import {
  configuredPageOrigin,
  ConfigResolutionError,
  CONNECTOR_RESTART_COMMAND,
  CONNECTOR_SUPERVISOR_EXECUTABLES,
  DEFAULT_CONNECTOR_SUPERVISOR_TARGETS,
  LEGACY_CONNECTOR_LAUNCHD_LABEL,
  loadConfig,
  requireReviewHistoryDatabase,
  resolveConfigFilePath,
  resolveDispatchRosterPath,
  resolveFleetStatePath,
  resolveTaskLedgerPath,
} from "../src/config.ts";

void test("a host names its own page from its loopback port or configured domain", () => {
  const local = { bindHost: "::1", port: 4319, allowedOrigins: ["http://127.0.0.1:4319"] };
  assert.equal(configuredPageOrigin(local), "http://localhost:4319");
  assert.equal(configuredPageOrigin({ ...local, port: 0 }), undefined);
  assert.equal(configuredPageOrigin({ ...local, bindHost: "0.0.0.0" }), undefined);
  const hostname = ["cairn", "example", "test"].join(".");
  const publicOrigin = `https://${hostname}`;
  const allowedOrigins = [...local.allowedOrigins, publicOrigin];
  const access = { teamDomain: hostname, audienceTag: "a".repeat(64) };
  assert.equal(configuredPageOrigin({ ...local, allowedOrigins }, hostname), "http://localhost:4319");
  assert.equal(configuredPageOrigin({ ...local, allowedOrigins, access }, hostname), publicOrigin);
  assert.equal(configuredPageOrigin({ ...local, access }, hostname), undefined);
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const expectedIdentityBearingConfigPaths = [
  "notifications.hostNodeId",
  "notifications.bindHost",
  "notifications.port",
  "notifications.ntfy.serverUrl",
  "notifications.ntfy.topic",
  "notifications.ntfy.token",
  "notifications.sources.email",
  "notifications.sources.slack",
  "notifications.sources.discord",
  "notifications.stateDirectory",
  "sidecar.bindHost",
  "sidecar.port",
  "sidecar.allowedOrigins",
  "sidecar.authToken",
  "sidecar.access.teamDomain",
  "sidecar.access.audienceTag",
  "sidecar.access.operatorEmail",
  "sidecar.appAccess.teamDomain",
  "sidecar.appAccess.audienceTag",
  "sidecar.appListener.bindHost",
  "sidecar.appListener.port",
  "sidecar.appListener.certPath",
  "sidecar.appListener.keyPath",
  "sidecar.fleet.machines",
  "sidecar.fleetDefaults.path",
  "sidecar.githubActions.repository",
  "sidecar.githubActions.token",
  "sidecar.githubActions.runnerToNode",
  "daemon.baseUrl",
  "daemon.stateFeedUrl",
  "daemon.nodeId",
  "paths.sessionRoot",
  "paths.corpusRoot",
  "paths.spawnRoot",
  "corpus.canonicalNodeId",
  "corpus.authoringRoot",
  "corpus.databasePath",
  "reviewHistory.dataHostNodeId",
  "reviewHistory.databasePath",
  "tunnel.name",
  "fleet.reviewResearchHostNodeId",
  "tunnel.browserHostname",
  "tunnel.uplinkHostname",
  "tunnel.relayHostname",
  "modelRelay.bindHost",
  "modelRelay.port",
  "modelRelay.gatewayNodeId",
  "modelRelay.review.providerNodeId",
  "modelRelay.review.clientNodeIds",
  "tunnel.id",
  "tunnel.credentialsFile",
  "connector.uplink.url",
  "connector.uplink.bindHost",
  "connector.uplink.port",
  "connector.uplink.credentialPath",
  "connector.paths.spawnRoot",
  "connector.paths.reviewRoundTokenDirectory",
  "connector.paths.stateRoot",
  "connector.supervisor.label",
  "connector.supervisor.taskName",
  "connector.supervisor.unitName",
  "connector.daemon.clientSocketUrl",
  "connector.daemon.forkCommit",
  "connector.corpusApprovalAccess.teamDomain",
  "connector.corpusApprovalAccess.audienceTag",
  "connector.corpusPublisher.nodePath",
  "connector.corpusPublisher.serverPath",
  "connector.corpusMcpHost.nodePath",
  "connector.corpusMcpHost.serverPath",
  "connector.transcript.claudeHome",
  "connector.transcript.codexHome",
  "connector.transcript.geminiHome",
  "connector.transcript.codexExecutablePath",
  "connector.modelGateway.relayUrl",
  "connector.modelGateway.clientKeyPath",
  "connector.modelGateway.claude.port",
  "connector.modelGateway.claude.caCertPath",
  "connector.modelGateway.codex.port",
  "connector.modelGateway.gemini.port",
  "connector.yoAdapter.relayUrl",
  "connector.yoAdapter.adapterPort",
  "connector.yoAdapter.listenPort",
] as const;

function validConfigInput(): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 8787,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: ["https://example.test"],
      authToken: "a".repeat(32),
      access: {
        teamDomain: ["a-team", "example", "test"].join("."),
        audienceTag: "b".repeat(64),
      },
      fleet: {
        machines: [
          { nodeId: "node-2", credentialPath: "/credentials/node-2.json" },
        ],
        uplink: { bindHost: "127.0.0.1", port: 4201 },
      },
      fleetDefaults: { path: "/config/cairn/fleet-defaults/models.env" },
      githubActions: {
        repository: "example/project",
        token: "c".repeat(32),
        runnerToNode: { "21": "node-2", "22": null },
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: "unix:///daemon-socket",
      nodeId: "node-1",
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 15_000,
      heartbeatIntervalMilliseconds: 5_000,
    },
    paths: {
      sessionRoot: "/sessions",
      corpusRoot: "/corpus",
      spawnRoot: "/workspace",
    },
    connector: {
      paths: { stateRoot: "/connector-state" },
      uplink: {
        url: "ws://127.0.0.1:4200/connector",
        bindHost: "127.0.0.1",
        port: 4200,
        credentialPath: "/credentials/machine.json",
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 500,
        reconnectMaxDelayMilliseconds: 30_000,
      },
      daemon: {
        clientSocketUrl: "unix:///daemon-client-socket",
        protocolVersion: 20,
        forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      corpusApprovalAccess: { teamDomain: ["a-team", "example", "test"].join("."), audienceTag: "b".repeat(64) },
      corpusPublisher: { nodePath: "/runtime/node", serverPath: "/publisher/server.mjs" },
      corpusMcpHost: { nodePath: "/runtime/node", serverPath: "/cairn-host/server.mjs" },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 8,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 5_000,
      },
    },
    tunnel: { name: "cairn" },
    notifications: {
      hostNodeId: "node-1", bindHost: "10.0.0.208", port: 8791, stateDirectory: "/notification-state",
      ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: "publisher-token".repeat(3) },
      sources: { email: "email-secret".repeat(3), slack: "slack-secret".repeat(3), discord: "discord-secret".repeat(3) },
    },
  };
}

function withoutConfigPath(
  configInput: CairnConfigInput,
  configPath: string,
): Record<string, unknown> {
  const inputCopy = structuredClone(configInput) as Record<string, unknown>;
  const pathSegments = configPath.split(".");
  const lastPathSegment = pathSegments.at(-1);
  if (lastPathSegment === undefined) {
    throw new Error("config path must not be empty");
  }

  let currentValue = inputCopy;
  for (const pathSegment of pathSegments.slice(0, -1)) {
    const childValue = currentValue[pathSegment];
    if (typeof childValue !== "object" || childValue === null || Array.isArray(childValue)) {
      throw new Error(`config path is not an object path: ${configPath}`);
    }
    currentValue = childValue as Record<string, unknown>;
  }
  delete currentValue[lastPathSegment];
  return inputCopy;
}

function assertNotificationIdentityPath(configPath: string): void {
  const result = configSchema.safeParse(withoutConfigPath(validConfigInput(), configPath));
  assert.equal(result.success, true, "notification validation must stay isolated from plane loading");
  if (!result.success) throw new Error("shared config unexpectedly refused a notification omission");
  const reading = result.data.notifications;
  const optionalSource = configPath === "notifications.sources.slack" || configPath === "notifications.sources.discord";
  if (optionalSource) {
    assert.equal(reading?.kind, "configured");
    if (reading?.kind !== "configured") throw new Error("optional source omission unexpectedly refused");
    const source = configPath === "notifications.sources.slack" ? "slack" : "discord";
    assert.equal(reading.config.sources[source], undefined, `${configPath} must not invent a credential`);
    return;
  }
  assert.equal(reading?.kind, "invalid", `${configPath} must remain required by the worker`);
  if (reading?.kind === "invalid") assert.ok(reading.paths.includes(configPath.slice("notifications.".length)));
}

void test("resolves the documented XDG config location", () => {
  assert.equal(
    resolveConfigFilePath({ XDG_CONFIG_HOME: "/tmp/config-home", HOME: "/home/operator" }),
    join("/tmp/config-home", "cairn", "config.json"),
  );
  assert.equal(
    resolveConfigFilePath({ HOME: "/home/operator" }),
    join("/home/operator", ".config", "cairn", "config.json"),
  );
});

void test("a process with neither HOME nor XDG_CONFIG_HOME finds its config under the OS home directory", () => {
  // A Windows child process (an MCP server under codex) carries USERPROFILE but no HOME.
  assert.equal(resolveConfigFilePath({}), join(homedir(), ".config", "cairn", "config.json"));
  assert.equal(
    resolveConfigFilePath({ HOME: "", XDG_CONFIG_HOME: "" }),
    join(homedir(), ".config", "cairn", "config.json"),
  );
});

void test("resolves the dispatch roster beside the config by default and accepts an absolute override", () => {
  assert.equal(
    resolveDispatchRosterPath(undefined, { XDG_CONFIG_HOME: "/tmp/config-home", HOME: "/home/operator" }),
    join("/tmp/config-home", "cairn", "dispatch-roster.json"),
  );
  assert.equal(resolveDispatchRosterPath("/var/lib/cairn/dispatch-roster.json"), "/var/lib/cairn/dispatch-roster.json");
  assert.throws(
    () => resolveDispatchRosterPath("relative-roster.json"),
    /dispatch roster path must be an absolute path/u,
  );
});

const BASE_RELAY = { bindHost: "127.0.0.1", port: 8795, gatewayNodeId: "gateway-machine" };
const VALID_REVIEW = { providerNodeId: "provider-node", clientNodeIds: ["client-node"] };
const reviewProvider = { role: "provider", relayUrl: "wss://127.0.0.1", adapterPort: 43187 };
const reviewClient = { role: "client", relayUrl: reviewProvider.relayUrl, listenPort: 43188 };
function withReviewGateway(adapter: unknown, key: "reviewGateway" | "yoAdapter", yoAdapter?: unknown) {
  const input = withModelGateway({ ...VALID_MODEL_GATEWAY, gemini: { port: 18317 } });
  return { ...input, connector: { ...input.connector, yoAdapter, [key]: adapter } } as CairnConfigInput;
}

const appAudienceTag = "1234".repeat(16);
const appListener = { bindHost: "0.0.0.0", port: 8443, certPath: join(tmpdir(), "cert"), keyPath: join(tmpdir(), "key") };
void test("identity-bearing schema fields have no fallback defaults", () => {
  assert.notEqual(expectedIdentityBearingConfigPaths.length, 0);
  assert.deepEqual(identityBearingConfigPaths, expectedIdentityBearingConfigPaths);
  const appListenerInput = validConfigInput();
  appListenerInput.sidecar.appListener = appListener;
  assert.equal(configSchema.safeParse(appListenerInput).success, true);
  for (const configPath of expectedIdentityBearingConfigPaths) {
    if (
      configPath === "paths.spawnRoot"
      || configPath === "connector.paths.spawnRoot"
      || configPath === "connector.paths.reviewRoundTokenDirectory"
      || configPath === "connector.supervisor.label"
      || configPath === "connector.supervisor.taskName"
      || configPath === "connector.supervisor.unitName"
      || configPath === "corpus.canonicalNodeId"
      || configPath === "corpus.authoringRoot"
      || configPath === "corpus.databasePath"
      || configPath.startsWith("reviewHistory.")
      || configPath.startsWith("connector.transcript.")
      || configPath === "fleet.reviewResearchHostNodeId"
      || configPath.startsWith("tunnel.") && configPath !== "tunnel.name"
    ) {
      continue;
    }
    if (configPath.startsWith("connector.modelGateway.") || configPath.startsWith("connector.yoAdapter.")) {
      const gatewayInput = withReviewGateway(configPath.endsWith("listenPort") ? reviewClient : reviewProvider, "yoAdapter");
      assert.equal(configSchema.safeParse(gatewayInput).success, true);
      assert.equal(configSchema.safeParse(withoutConfigPath(gatewayInput, configPath)).success, false, `${configPath} must remain required`);
      continue;
    }
    if (configPath.startsWith("modelRelay.")) {
      const relayInput = withRelay({ ...BASE_RELAY, ...(configPath.split(".")[1] === "review" ? { review: VALID_REVIEW } : {}) });
      assert.equal(configSchema.safeParse(relayInput).success, true);
      assert.equal(configSchema.safeParse(withoutConfigPath(relayInput, configPath)).success, false, `${configPath} must remain required`);
      continue;
    }
    const input = structuredClone(appListenerInput);
    if (configPath.startsWith("sidecar.appAccess.")) input.sidecar.appAccess = { teamDomain: input.sidecar.access!.teamDomain, audienceTag: appAudienceTag };
    const result = configSchema.safeParse(withoutConfigPath(input, configPath));
    if (configPath === "sidecar.access.operatorEmail") {
      assert.equal(result.success, true);
      assert.equal(result.data.sidecar.access?.operatorEmail, undefined);
      continue;
    }
    if (configPath.startsWith("notifications.")) {
      assertNotificationIdentityPath(configPath);
      continue;
    }
    assert.equal(result.success, false, `${configPath} must remain required`);
  }
});

void test("app Access requires a separate audience and rejects unknown config fields", () => {
  const input = validConfigInput().sidecar;
  const schema = configSchema.shape.sidecar;
  const appAccess = { teamDomain: input.access!.teamDomain, audienceTag: appAudienceTag };
  assert.equal(schema.parse(input).appAccess, undefined);
  assert.deepEqual(schema.parse({ ...input, appAccess }).appAccess, appAccess);
  assert.equal(schema.safeParse({ ...input, appAccess: { ...appAccess, operatorEmail: "operator@example.test" } }).success, false);
  assert.equal(schema.safeParse({ ...input, appAccess: { ...appAccess, audienceTag: input.access!.audienceTag } }).success, false);
  assert.equal(schema.safeParse({ ...input, access: undefined, appAccess }).success, false);
  assert.equal(schema.safeParse({ ...input, hostMode: "local", appAccess }).success, false);
});

void test("the app listener opts in with strict absolute TLS paths and keeps the local operator bind on loopback", () => {
  const input = validConfigInput();
  const sidecar = { ...input.sidecar, hostMode: "local" as const, access: undefined, bindHost: "127.0.0.1" };
  const base = { ...input, sidecar, tunnel: { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER } };
  assert.equal(configSchema.parse(base).sidecar.appListener, undefined);
  assert.deepEqual(configSchema.parse({ ...base, sidecar: { ...sidecar, appListener } }).sidecar.appListener, appListener);
  for (const invalid of [
    { bindHost: appListener.bindHost, port: appListener.port },
    { ...appListener, certPath: undefined }, { ...appListener, keyPath: undefined },
    { ...appListener, certPath: "cert" }, { ...appListener, keyPath: "key" },
    { ...appListener, plaintext: true },
  ]) {
    assert.equal(configSchema.safeParse({ ...base, sidecar: { ...sidecar, appListener: invalid } }).success, false);
  }
  assert.equal(configSchema.safeParse({ ...base, sidecar: { ...sidecar, bindHost: appListener.bindHost, appListener } }).success, false);
});

void test("a config file that still names a remote seat worker loads", () => {
  const reviewHistory = { dataHostNodeId: "review-data-host", seatWorkerNodeId: "m1" };
  assert.equal(configSchema.safeParse({ ...validConfigInput(), reviewHistory }).success, true);
});

void test("review settings resolve only the identity configured on each machine", async () => {
  const input = validConfigInput();
  const reviewHistory = { dataHostNodeId: "review-data-host" };
  assert.equal(configSchema.parse(input).reviewHistory, undefined);
  await withConfigFile({ ...input, reviewHistory }, async (configPath) => {
    const member = await loadConfig({ configPath });
    assert.deepEqual(member.reviewHistory, reviewHistory);
    assert.throws(() => requireReviewHistoryDatabase(member, configPath, configPath), /configured data host/u);
    assert.equal(configSchema.safeParse({ ...input, reviewHistory: { ...reviewHistory, databasePath: configPath } }).success, false);
  });
  assert.equal(configSchema.safeParse({ ...input, reviewHistory: {} }).success, false);
  assert.equal(configSchema.safeParse({ ...input, reviewHistory: { dataHostNodeId: "n".repeat(65) } }).success, false);
  assert.equal(configSchema.safeParse({ ...input, reviewHistory: { dataHostNodeId: input.daemon.nodeId } }).success, false);
});

void test("subscription scoring takes an optional launcher fingerprint and requires a separate executor", () => {
  const input = validConfigInput();
  const root = tmpdir();
  const unpinned = { command: join(root, "claude"), profile: join(root, "judge"), registryPath: join(root, "judge.json") };
  const subscriptionJudge = { ...unpinned, fingerprint: "a".repeat(64) };
  const databasePath = join(root, "reviews.db");
  const parse = (reviewHistory: object) => configSchema.safeParse({ ...input, reviewHistory });
  assert.equal(configSchema.parse({ ...input, reviewHistory: { dataHostNodeId: "review-data-host" } }).reviewHistory?.subscriptionJudge, undefined);
  assert.equal(parse({ dataHostNodeId: "review-data-host", subscriptionJudge }).success, true);
  assert.equal(parse({ dataHostNodeId: "review-data-host", subscriptionJudge: unpinned }).success, true);
  assert.equal(parse({ dataHostNodeId: "review-data-host", subscriptionJudge: { ...subscriptionJudge, fingerprint: "bad" } }).success, false);
  const accounted = { ...unpinned, account: "JUDGE@example.invalid" };
  const named = parse({ dataHostNodeId: "review-data-host", subscriptionJudge: accounted });
  assert.equal(named.data?.reviewHistory?.subscriptionJudge?.account, "judge@example.invalid");
  assert.equal(parse({ dataHostNodeId: "review-data-host", subscriptionJudge: { ...unpinned, account: "judge" } }).success, false);
  assert.equal(named.data?.reviewHistory?.subscriptionJudge?.organization, undefined);
  const organization = "00000000-0000-4000-8000-00000000000A";
  const placed = parse({ dataHostNodeId: "review-data-host", subscriptionJudge: { ...accounted, organization } });
  assert.equal(placed.data?.reviewHistory?.subscriptionJudge?.organization, organization.toLowerCase());
  assert.equal(parse({ dataHostNodeId: "review-data-host", subscriptionJudge: { ...accounted, organization: "team" } }).success, false);
  assert.throws(() => configModule.parseExistingConfig(JSON.stringify({ ...input,
    reviewHistory: { dataHostNodeId: "review-data-host", subscriptionJudge: { ...unpinned, organization } } }), "judge-fixture.json"),
    /\(reviewHistory\.subscriptionJudge\.organization needs reviewHistory\.subscriptionJudge\.account\)/u);
  assert.equal(parse({ dataHostNodeId: input.daemon.nodeId, databasePath }).success, true);
  const onDataHost = parse({ dataHostNodeId: input.daemon.nodeId, databasePath, subscriptionJudge });
  assert.equal(onDataHost.success, false);
  assert.match(onDataHost.error?.issues.map(({ message }) => message).join() ?? "", /separate executor/u);
});

void test("the Codex judge setting stands alone on a member and never on the data host", () => {
  const input = validConfigInput();
  const root = tmpdir();
  const codexJudge = { command: join(root, "codex"), registryPath: join(root, "models.env") };
  const subscriptionJudge = { command: join(root, "claude"), profile: join(root, "judge"), registryPath: join(root, "models.env") };
  const parse = (reviewHistory: object) => configSchema.safeParse({ ...input, reviewHistory });
  const messages = (reviewHistory: object) => parse(reviewHistory).error?.issues.map(({ message }) => message) ?? [];
  assert.equal(parse({ dataHostNodeId: "review-data-host", codexJudge }).success, true);
  assert.equal(parse({ dataHostNodeId: "review-data-host", codexJudge: { ...codexJudge, command: "codex" } }).success, false);
  assert.throws(() => configModule.parseExistingConfig(JSON.stringify({ ...input,
    reviewHistory: { dataHostNodeId: "review-data-host", codexJudge, subscriptionJudge } }), "judge-fixture.json"),
    /\(reviewHistory\.subscriptionJudge stands alone: remove it, or remove the other review judge settings\)/u);
  assert.deepEqual(messages({ dataHostNodeId: input.daemon.nodeId, databasePath: join(root, "history"), codexJudge }),
    ["Subscription judging requires a separate executor"]);
});

void test("a config sets both gateway judges together and no other pair with the own-login judge", () => {
  const input = validConfigInput();
  const root = tmpdir();
  const pooled = { command: join(root, "claude"), registryPath: join(root, "models.env") };
  const judges = { subscriptionJudge: { ...pooled, profile: join(root, "judge") }, codexJudge: pooled, claudeJudge: pooled };
  const messages = (reviewHistory: object) =>
    configSchema.safeParse({ ...input, reviewHistory }).error?.issues.map(({ message }) => message) ?? [];
  assert.deepEqual(messages({ dataHostNodeId: "review-data-host", claudeJudge: pooled }), []);
  assert.notDeepEqual(messages({ dataHostNodeId: "review-data-host", claudeJudge: { ...pooled, command: "claude" } }), []);
  assert.notDeepEqual(messages({ dataHostNodeId: "review-data-host", claudeJudge: { ...pooled, registryPath: "registry" } }), []);
  assert.deepEqual(messages({ dataHostNodeId: input.daemon.nodeId, databasePath: join(root, "history"), claudeJudge: pooled }),
    ["Subscription judging requires a separate executor"]);
  assert.deepEqual(messages({ dataHostNodeId: "review-data-host", claudeJudge: pooled, codexJudge: pooled }), [], "both gateway judges");
  for (const names of [["subscriptionJudge", "claudeJudge"], ["subscriptionJudge", "codexJudge", "claudeJudge"]] as const) {
    const reviewHistory = { dataHostNodeId: "review-data-host", ...Object.fromEntries(names.map(name => [name, judges[name]])) };
    const rule = "reviewHistory.subscriptionJudge stands alone: remove it, or remove the other review judge settings";
    assert.deepEqual(messages(reviewHistory), [rule]);
    assert.throws(() => configModule.parseExistingConfig(JSON.stringify({ ...input, reviewHistory }), "judge-fixture.json"),
      (error: Error) => error.message.includes(`(${rule})`), rule);
  }
});

void test("review database preflight verifies one readable canonical filename", async () => {
  const input = validConfigInput();
  await withConfigFile(input, async (configPath) => {
    const directory = dirname(configPath);
    const databasePath = join(directory, "review.db");
    const hardLink = join(directory, "alias.db");
    const reviewHistory = { dataHostNodeId: input.daemon.nodeId, databasePath };
    await writeFile(configPath, JSON.stringify({ ...input, reviewHistory }));
    const config = await loadConfig({ configPath });
    assert.throws(() => requireReviewHistoryDatabase(config, databasePath, configPath), /readable regular file/u);
    await writeFile(databasePath, "existing database fixture");
    const canonical = await realpath(databasePath);
    assert.equal(requireReviewHistoryDatabase(config, databasePath, configPath), canonical);
    if (process.platform !== "win32") {
      const symbolicLink = join(directory, "symbolic.db");
      await symlink(databasePath, symbolicLink);
      assert.equal(requireReviewHistoryDatabase(config, symbolicLink, configPath), canonical);
    }
    assert.throws(() => requireReviewHistoryDatabase(config, "review.db", configPath), /absolute and local/u);
    assert.throws(() => requireReviewHistoryDatabase(config, configPath, configPath), /different review databases/u);
    await link(databasePath, hardLink);
    assert.throws(() => requireReviewHistoryDatabase(config, hardLink, configPath), /readable regular file/u);
  });
});

void test("the Access block refuses anything but a bare team hostname and a 64-hex audience tag", () => {
  const configInput = validConfigInput();
  const realTeamDomain = ["cairn-fixture", "cloudflareaccess", "com"].join(".");
  const realAudienceTag =
    "a054a0ed4c129ffb10ceead62d0f9d635b47a1a476367b0cbf3857a3d0503bfe";
  const parseAccess = (access: Record<string, string>) =>
    configSchema.safeParse({ ...configInput, sidecar: { ...configInput.sidecar, access } });

  assert.equal(
    parseAccess({ teamDomain: realTeamDomain, audienceTag: realAudienceTag }).success,
    true,
    "the deployed pair must parse",
  );
  for (const teamDomain of [`https://${realTeamDomain}`, `${realTeamDomain}/cdn-cgi`]) {
    assert.equal(
      parseAccess({ teamDomain, audienceTag: realAudienceTag }).success,
      false,
      teamDomain,
    );
  }
  for (const audienceTag of [realAudienceTag.slice(0, 63), realAudienceTag.toUpperCase()]) {
    assert.equal(
      parseAccess({ teamDomain: realTeamDomain, audienceTag }).success,
      false,
      audienceTag,
    );
  }
});

void test("every load failure carries its kind: missing, unreadable, malformed or invalid (CAI-2065)", async (context) => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-failure-"));
  context.after(() => rm(temporaryDirectory, { force: true, recursive: true }));
  const failureOf = (options: Parameters<typeof loadConfig>[0]) => loadConfig(options).then(() => "loaded", (error: unknown) => {
    assert.ok(error instanceof ConfigResolutionError, String(error));
    return error.failure;
  });
  const write = async (name: string, contents: string): Promise<string> => {
    const configPath = join(temporaryDirectory, name);
    await writeFile(configPath, contents, "utf8");
    return configPath;
  };

  const directoryPath = join(temporaryDirectory, "directory.json");
  await mkdir(directoryPath);
  const lockedPath = await write("locked.json", JSON.stringify(validConfigInput()));
  await chmod(lockedPath, 0o000);

  assert.equal(await failureOf({ configPath: join(temporaryDirectory, "absent.json") }), "missing");
  assert.equal(await failureOf({ environment: { XDG_CONFIG_HOME: "relative/config-home" } }), "unreadable");
  assert.equal(await failureOf({ configPath: directoryPath }), "unreadable");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    assert.equal(await failureOf({ configPath: lockedPath }), "unreadable");
  }
  assert.equal(await failureOf({ configPath: await write("empty.json", "") }), "malformed");
  assert.equal(await failureOf({ configPath: await write("truncated.json", '{"sidecar": {') }), "malformed");
  assert.equal(await failureOf({ configPath: await write("valid.json", JSON.stringify(validConfigInput())) }), "loaded");
  const tokenConfig = validConfigInput();
  assert.ok(tokenConfig.connector);
  tokenConfig.connector.paths.reviewRoundTokenDirectory = join(homedir(), "round-tokens");
  await assert.rejects(loadConfig({ configPath: await write("token-home.json", JSON.stringify(tokenConfig)), environment: { HOME: temporaryDirectory } }), (error: unknown) => {
    assert.ok(error instanceof ConfigResolutionError);
    assert.equal(error.failure, "invalid");
    assert.deepEqual(error.issues, [{ code: "custom", missing: false, path: "connector.paths.reviewRoundTokenDirectory", rule: "Review round token directory must resolve beneath the canonical home directory" }]);
    return /must resolve beneath the canonical home directory/u.test(error.message);
  });
});

void test("missing required keys name the key and config file", async () => {
  const requiredPaths = [
    "daemon.baseUrl", "sidecar.helloTimeoutMilliseconds",
    "connector.uplink.keepaliveIntervalMilliseconds", "connector.uplink.keepaliveTimeoutMilliseconds",
    "daemon.nodeId", "lease.ttlMilliseconds", "attach.maxQueueBytes",
    "attach.stalledSendTimeoutMilliseconds", "attach.maxFrameRingBytes", "attach.rebaselineTimeoutMilliseconds",
    "input.daemonCallDeadlineMilliseconds", "input.maxReplyFrameBytes", "input.deliveryTimeoutMilliseconds",
    "input.pollIntervalMilliseconds", "input.observationLines", "feed.heartbeatSilenceMilliseconds",
    "feed.heartbeatIntervalMilliseconds", "connector.paths.stateRoot", "connector.paths",
  ];
  await withConfigFile(validConfigInput(), async (configPath) => {
    for (const requiredPath of requiredPaths) {
      await writeFile(configPath, JSON.stringify(withoutConfigPath(validConfigInput(), requiredPath)), "utf8");
      await assert.rejects(() => loadConfig({ configPath }), (error: unknown) => {
        assert.ok(error instanceof ConfigResolutionError);
        assert.equal(error.issues.length, 1);
        assert.equal(error.issues[0]?.path, requiredPath);
        assert.equal(error.issues[0]?.missing, true);
        assert.match(error.message, new RegExp(escapeRegExp(requiredPath), "u"));
        assert.match(error.message, new RegExp(escapeRegExp(configPath), "u"));
        return true;
      });
    }
  });
});

const RETIRED_KEY_SENTINEL = "sentinel-store-path-7c1f0e";

void test("CAI-2528: existing-config parsing and loading warn once per file and never rewrite it", async () => {
  const input = { ...validConfigInput(), agentRuntimeCredentials: RETIRED_KEY_SENTINEL };
  await withConfigFile(input, async (configPath) => {
    const text = await readFile(configPath, "utf8");
    const warnings: string[] = [];
    const options = { onWarning: (warning: string) => warnings.push(warning) };
    const parsed = configModule.parseExistingConfig(text, configPath, options);
    assert.equal(Object.hasOwn(parsed, "agentRuntimeCredentials"), false);
    assert.equal(parsed.daemon.nodeId, input.daemon.nodeId);
    assert.deepEqual(await loadConfig({ configPath, ...options }), parsed);
    assert.deepEqual(configModule.parseExistingConfig(text, configPath, options), parsed);
    assert.deepEqual(warnings, [retiredKeyWarning(configPath)]);
    assert.ok(!warnings.join("\n").includes(RETIRED_KEY_SENTINEL));
    assert.equal(await readFile(configPath, "utf8"), text);
    const otherPath = join(configPath, "..", "other.json");
    configModule.parseExistingConfig(text, otherPath, options);
    assert.equal(warnings.length, 2);
  });
});

void test("CAI-2528: default existing-config warnings stay off stdout across repeated reads", async () => {
  await withConfigFile({ ...validConfigInput(), agentRuntimeCredentials: RETIRED_KEY_SENTINEL }, async (configPath) => {
    const moduleUrl = new URL("../src/config.ts", import.meta.url).href;
    const script = `import { readFileSync } from 'node:fs';
      const { parseExistingConfig, loadConfig } = await import(${JSON.stringify(moduleUrl)});
      const configPath = ${JSON.stringify(configPath)};
      const text = readFileSync(configPath, 'utf8');
      const config = parseExistingConfig(text, configPath);
      await loadConfig({ configPath });
      parseExistingConfig(text, configPath);
      process.stdout.write(JSON.stringify(config));`;
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script], { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const { exitCode, stdout } = await collectExit(child);
    assert.equal(exitCode, 0, stderr);
    assert.equal(stderr, `${retiredKeyWarning(configPath)}\n`);
    assert.ok(!stdout.includes("agentRuntimeCredentials"));
    assert.ok(!`${stderr}${stdout}`.includes(RETIRED_KEY_SENTINEL));
  });
});

function retiredKeyWarning(configPath: string): string {
  return `config ${configPath}: "agentRuntimeCredentials" is ignored by this release; keep it for older Cairn processes and rollback until a wipe and reinstall`;
}

async function withConfigFile<Result>(
  configInput: unknown,
  run: (configPath: string) => Promise<Result>,
): Promise<Result> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-retired-key-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  await writeFile(configPath, JSON.stringify(configInput), "utf8");
  try {
    return await run(configPath);
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

async function collectExit(child: ChildProcessWithoutNullStreams): Promise<{ exitCode: number | null; stdout: string }> {
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const [exitCode] = (await once(child, "close")) as [number | null];
  return { exitCode, stdout };
}

void test("the retired store path never reaches the warning or an error the same file raises", async () => {
  const brokenConfig = {
    ...withoutConfigPath(validConfigInput(), "daemon.baseUrl"),
    agentRuntimeCredentials: { storePath: RETIRED_KEY_SENTINEL },
  };
  await withConfigFile(brokenConfig, async (configPath) => {
    const warnings: string[] = [];
    await assert.rejects(
      () => loadConfig({ configPath, onWarning: (message) => warnings.push(message) }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigResolutionError);
        assert.deepEqual(error.issues.map((issue) => issue.path), ["daemon.baseUrl"]);
        assert.equal(error.message.includes(RETIRED_KEY_SENTINEL), false, error.message);
        assert.equal(JSON.stringify(error).includes(RETIRED_KEY_SENTINEL), false);
        assert.equal(inspect(error).includes(RETIRED_KEY_SENTINEL), false);
        return true;
      },
    );
    assert.deepEqual(warnings, [retiredKeyWarning(configPath)]);
  });
});

void test("uplink keepalive timeout must be less than its interval", () => {
  const validResult = configSchema.safeParse(validConfigInput());
  assert.equal(validResult.success, true, inspect(validResult, { depth: 6 }));

  for (const keepaliveTimeoutMilliseconds of [25_000, 25_001]) {
    const configInput = validConfigInput();
    const result = configSchema.safeParse({
      ...configInput,
      connector: {
        ...configInput.connector,
        uplink: {
          ...configInput.connector?.uplink,
          keepaliveTimeoutMilliseconds,
        },
      },
    });
    assert.equal(result.success, false, `${keepaliveTimeoutMilliseconds} must be refused`);
    if (!result.success) {
      assert.deepEqual(result.error.issues[0]?.path, ["connector", "uplink", "keepaliveTimeoutMilliseconds"]);
    }
  }
});

void test("heartbeat interval must be less than heartbeat silence", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-heartbeat-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  const configInput = validConfigInput();
  configInput.feed.heartbeatIntervalMilliseconds =
    configInput.feed.heartbeatSilenceMilliseconds;
  await writeFile(configPath, JSON.stringify(configInput), "utf8");

  try {
    await assert.rejects(
      () => loadConfig({ configPath }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigResolutionError);
        assert.equal(error.issues.length, 1);
        assert.equal(error.issues[0]?.path, "feed.heartbeatIntervalMilliseconds");
        assert.equal(error.issues[0]?.missing, false);
        assert.match(error.message, /feed\.heartbeatIntervalMilliseconds/u);
        return true;
      },
    );
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("credentials stay out of serialized config and validation errors", async () => {
  const configInput = validConfigInput();
  const parsedConfig = configSchema.parse(configInput);
  const credentialValue = configInput.sidecar.authToken;
  if (credentialValue === null) {
    throw new Error("expected valid fixture to contain an auth token");
  }
  assert.doesNotMatch(JSON.stringify(parsedConfig), new RegExp(credentialValue, "u"));
  assert.doesNotMatch(inspect(parsedConfig), new RegExp(credentialValue, "u"));
  assert.equal(String(parsedConfig.sidecar.authToken), "[REDACTED]");
  const actions = configInput.sidecar.githubActions!;
  assert.equal(parsedConfig.sidecar.githubActions?.token.reveal(), actions.token);
  assert.deepEqual(parsedConfig.sidecar.githubActions?.runnerToNode, actions.runnerToNode);
  assert.ok(!JSON.stringify(parsedConfig).includes(actions.token));

  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  await writeFile(configPath, JSON.stringify(configInput), "utf8");

  try {
    const loadedConfig = await loadConfig({ configPath });
    assert.equal(loadedConfig.sidecar.authToken.reveal(), credentialValue);
    assert.doesNotMatch(JSON.stringify(loadedConfig), new RegExp(credentialValue, "u"));

    const incompleteConfig = withoutConfigPath(configInput, "daemon.baseUrl");
    await writeFile(configPath, JSON.stringify(incompleteConfig), "utf8");
    await assert.rejects(
      () => loadConfig({ configPath }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigResolutionError);
        assert.doesNotMatch(error.message, new RegExp(credentialValue, "u"));
        assert.doesNotMatch(JSON.stringify(error), new RegExp(credentialValue, "u"));
        return true;
      },
    );
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("short auth tokens stay out of validation errors", async () => {
  const shortCredential = "short-token";
  const invalidConfigInput: CairnConfigInput = {
    ...validConfigInput(),
    sidecar: {
      ...validConfigInput().sidecar,
      authToken: shortCredential,
    },
  };
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  await writeFile(configPath, JSON.stringify(invalidConfigInput), "utf8");

  try {
    await assert.rejects(
      () => loadConfig({ configPath }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigResolutionError);
        assert.equal(error.issues[0]?.code, "custom");
        assert.doesNotMatch(error.message, new RegExp(shortCredential, "u"));
        assert.doesNotMatch(JSON.stringify(error.issues), new RegExp(shortCredential, "u"));
        return true;
      },
    );
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("sidecar config permits ephemeral ports and tokenless loopback mode", () => {
  const configInput = validConfigInput();
  const result = configSchema.safeParse({
    ...configInput,
    sidecar: {
      bindHost: configInput.sidecar.bindHost,
      port: 0,
      helloTimeoutMilliseconds: configInput.sidecar.helloTimeoutMilliseconds,
      allowedOrigins: configInput.sidecar.allowedOrigins,
      authToken: null,
    },
  });

  assert.equal(result.success, true);
  if (!result.success) {
    throw new Error("expected tokenless ephemeral-port config to validate");
  }
  assert.equal(result.data.sidecar.port, 0);
  assert.equal(result.data.sidecar.authToken.isConfigured(), false);
});

void test("sidecar config rejects multiline, empty and padded director copy crews", () => {
  const config = validConfigInput();
  const result = configSchema.safeParse({ ...config, sidecar: { ...config.sidecar, directorCopyCrews: ["build\nreview", "", " \t", " build\nreview ", " cairn", "cairn ", "build review"] } });
  assert.deepEqual(result.error?.issues.map(issue => issue.path), [0, 1, 2, 3, 4, 5].map(index => ["sidecar", "directorCopyCrews", index]));
});

void test("CAI-5281: sidecar config takes log or send for the ready ticket notices and refuses another word", () => {
  const config = validConfigInput();
  const parse = (readyTicketNotices: unknown) => configSchema.safeParse({ ...config, sidecar: { ...config.sidecar, readyTicketNotices } });
  assert.deepEqual(["log", "send"].map(value => parse(value).data?.sidecar.readyTicketNotices), ["log", "send"]);
  assert.equal(parse("on").success, false);
});

void test("the low disk setting fills in the half that is left out and refuses a wrong one", () => {
  const config = validConfigInput();
  const parse = (lowDisk: unknown) => configSchema.safeParse({ ...config, sidecar: { ...config.sidecar, lowDisk } });
  assert.deepEqual([{}, { freeGigabytes: 900 }, { freePercent: 0 }].map(value => parse(value).data?.sidecar.lowDisk), [
    { freeGigabytes: 20, freePercent: 5 }, { freeGigabytes: 900, freePercent: 5 }, { freeGigabytes: 20, freePercent: 0 }]);
  for (const wrong of [{ freeGigabytes: -1 }, { freePercent: 101 }, { freeGB: 5 }, 20]) assert.equal(parse(wrong).success, false);
});

void test("a config file that still has the retired laneAutoClose loads", () => {
  const config = validConfigInput();
  for (const laneAutoClose of [{ enabled: true }, { machines: { "test-member": true } }, {}]) {
    assert.equal(configSchema.safeParse({ ...config, sidecar: { ...config.sidecar, laneAutoClose } }).success, true);
  }
});

/** Drops one whole config section, which is how the fleet shapes below differ from each other. */
function withoutConfigSection(
  configInput: CairnConfigInput,
  sectionName: "connector" | "fleet",
): Record<string, unknown> {
  const inputCopy = structuredClone(configInput) as Record<string, unknown>;
  if (sectionName === "connector") {
    delete inputCopy.connector;
    return inputCopy;
  }
  const sidecarSection = inputCopy.sidecar as Record<string, unknown>;
  delete sidecarSection.fleet;
  return inputCopy;
}

void test("a sidecar that carries a fleet registry and no connector of its own is valid", () => {
  const result = configSchema.safeParse(withoutConfigSection(validConfigInput(), "connector"));
  assert.equal(result.success, true, inspect(result, { depth: 6 }));
  assert.deepEqual(result.success ? result.data.sidecar.fleet?.machines : undefined, [
    { nodeId: "node-2", credentialPath: "/credentials/node-2.json" },
  ]);
});

void test("connector spawn root inherits the machine root unless explicitly configured", () => {
  const withoutRoot = configSchema.safeParse(validConfigInput());
  assert.equal(withoutRoot.success ? withoutRoot.data.connector?.paths.stateRoot : undefined, "/connector-state");
  assert.equal(withoutRoot.success, true, inspect(withoutRoot, { depth: 6 }));
  assert.equal(
    withoutRoot.success ? withoutRoot.data.connector?.paths.spawnRoot : "parse failed",
    "/workspace",
  );

  const withRoot = configSchema.safeParse({
    ...validConfigInput(),
    connector: {
      ...validConfigInput().connector,
      paths: { stateRoot: "/connector-state", spawnRoot: "/connector-workspace" },
    },
  });
  assert.equal(withRoot.success, true, inspect(withRoot, { depth: 6 }));
  assert.equal(
    withRoot.success ? withRoot.data.connector?.paths.spawnRoot : "parse failed",
    "/connector-workspace",
  );
});

void test("connector restart supervisor targets are configurable, nullable, and platform-specific", () => {
  const launchdConfig = configSchema.parse({
    ...validConfigInput(),
    connector: {
      ...validConfigInput().connector,
      supervisor: { kind: "launchd", label: "net.example.cairn-connector" },
    },
  });
  assert.deepEqual(launchdConfig.connector?.supervisor, {
    kind: "launchd",
    label: "net.example.cairn-connector",
  });

  const windowsConfig = configSchema.parse({
    ...validConfigInput(),
    connector: {
      ...validConfigInput().connector,
      supervisor: { kind: "windows-task", taskName: "cairn-connector" },
    },
  });
  assert.deepEqual(windowsConfig.connector?.supervisor, {
    kind: "windows-task",
    taskName: "cairn-connector",
  });

  const noSupervisorConfig = configSchema.parse({
    ...validConfigInput(),
    connector: { ...validConfigInput().connector, supervisor: null },
  });
  assert.equal(noSupervisorConfig.connector?.supervisor, null);
  assert.equal(
    configSchema.parse(validConfigInput()).connector?.restartTimeoutMilliseconds,
    15_000,
  );

  assert.equal(configSchema.parse(validConfigInput()).connector?.allowBypass, false, "a config without allowBypass refuses bypass");
  assert.equal(configSchema.parse({
    ...validConfigInput(),
    connector: { ...validConfigInput().connector, allowBypass: true },
  }).connector?.allowBypass, true);
  assert.equal(configSchema.safeParse({
    ...validConfigInput(),
    connector: { ...validConfigInput().connector, allowBypass: "yes" },
  }).success, false);

  const invalidLabelConfig = configSchema.safeParse({
    ...validConfigInput(),
    connector: {
      ...validConfigInput().connector,
      supervisor: { kind: "launchd", label: "../connector" },
    },
  });
  assert.equal(invalidLabelConfig.success, false);
});

void test("connector.laneHiddenSkills parses optional defaults and rejects malformed skill or repository entries", () => {
  assert.equal(configSchema.parse(validConfigInput()).connector?.laneHiddenSkills, undefined);
  assert.deepEqual(configSchema.parse({
    ...validConfigInput(),
    connector: { ...validConfigInput().connector, laneHiddenSkills: {} },
  }).connector?.laneHiddenSkills, { skills: [], keepInRepositories: [] });
  assert.deepEqual(configSchema.parse({
    ...validConfigInput(),
    connector: {
      ...validConfigInput().connector,
      laneHiddenSkills: { skills: [" alpha-skill ", "beta:skill"], keepInRepositories: ["Example/Kept-Repo"] },
    },
  }).connector?.laneHiddenSkills, { skills: ["alpha-skill", "beta:skill"], keepInRepositories: ["example/kept-repo"] });
  for (const invalid of [
    { skills: [""] },
    { skills: ["bad'skill"] },
    { skills: ['bad"skill'] },
    { skills: ["bad\u2018skill"] },
    { skills: ["bad\u2019skill"] },
    { skills: ["bad\u201askill"] },
    { skills: ["bad\u201bskill"] },
    { skills: ["bad&skill"] },
    { skills: ["bad|skill"] },
    { skills: ["bad<skill"] },
    { skills: ["bad>skill"] },
    { skills: ["bad^skill"] },
    { skills: ["bad%skill"] },
    { skills: ["bad\nskill"] },
    { skills: ["bad\u0007skill"] },
    { keepInRepositories: ["example/repo.git"] },
    { keepInRepositories: ["not-a-slug"] },
    { skills: [], extra: true },
  ]) {
    assert.equal(configSchema.safeParse({
      ...validConfigInput(),
      connector: { ...validConfigInput().connector, laneHiddenSkills: invalid },
    }).success, false, JSON.stringify(invalid));
  }
});

void test("connector restart command, supervisor targets, and executables are complete", () => {
  assert.equal(CONNECTOR_RESTART_COMMAND, "cairn-connector restart");
  assert.deepEqual(DEFAULT_CONNECTOR_SUPERVISOR_TARGETS, {
    darwin: { kind: "launchd", label: "cairn.connector" },
    win32: { kind: "windows-task", taskName: "cairn-connector" },
  });
  // CAI-2830: the macOS default is the label install writes, so a config without a supervisor restarts the installed job.
  assert.equal(DEFAULT_CONNECTOR_SUPERVISOR_TARGETS.darwin.label, `${HOST_INSTALL_SERVICE_PREFIX}connector`);
  assert.deepEqual(CONNECTOR_SUPERVISOR_EXECUTABLES, {
    launchd: "launchctl",
    windowsTask: "powershell.exe",
    systemdUser: "systemctl",
  });
});

// CAI-2830: an older Mac connector job is recognised by shape, so a config without a supervisor still finds it.
void test("the older connector label shape matches reverse-domain labels and never the current label", () => {
  for (const label of ["net.example.cairn-connector", "com.example.team.cairn-connector"]) assert.ok(LEGACY_CONNECTOR_LAUNCHD_LABEL.test(label), label);
  for (const label of ["cairn.connector", "example.cairn-connector", "cairn-connector", "net.example.cairn-connector.extra",
    "net.example.cairn-connectors", " net.example.cairn-connector", "net.example.cairn-connector\n", "net/example.cairn-connector"]) {
    assert.equal(LEGACY_CONNECTOR_LAUNCHD_LABEL.test(label), false, label);
  }
});

void test("a systemd user supervisor names its unit without a type suffix", () => {
  const withUnit = (supervisor: unknown) => configSchema.safeParse({
    ...validConfigInput(),
    connector: { ...validConfigInput().connector, supervisor },
  });
  const accepted = withUnit({ kind: "systemd-user", unitName: "cairn.connector" });
  assert.equal(accepted.success, true);
  assert.deepEqual(accepted.data?.connector?.supervisor, { kind: "systemd-user", unitName: "cairn.connector" });
  for (const unitName of ["cairn.connector.service", "cairn.connector.SERVICE", "cairn.connector.timer", "../connector", ".connector", "", "a".repeat(248)]) {
    assert.equal(withUnit({ kind: "systemd-user", unitName }).success, false, unitName);
  }
  assert.equal(withUnit({ kind: "systemd-user", unitName: "a".repeat(247) }).success, true);
  assert.equal(withUnit({ kind: "systemd-user" }).success, false);
  assert.equal(withUnit({ kind: "systemd-user", unitName: "cairn.connector", label: "extra" }).success, false);
});

void test("an empty machines array is a valid empty fleet rather than an absent registry", () => {
  const configInput = validConfigInput();
  const result = configSchema.safeParse({
    ...configInput,
    sidecar: { ...configInput.sidecar, fleet: { machines: [] } },
  });
  assert.equal(result.success, true, inspect(result, { depth: 6 }));
  assert.deepEqual(result.success ? result.data.sidecar.fleet?.machines : undefined, []);
});

void test("a registry row is refused when it names no credential file or carries an unknown key", () => {
  const configInput = validConfigInput();
  const withoutCredentialPath = configSchema.safeParse({
    ...configInput,
    sidecar: { ...configInput.sidecar, fleet: { machines: [{ nodeId: "node-2" }] } },
  });
  assert.equal(withoutCredentialPath.success, false);
  const withSecretInline = configSchema.safeParse({
    ...configInput,
    sidecar: {
      ...configInput.sidecar,
      fleet: {
        machines: [
          { nodeId: "node-2", credentialPath: "/credentials/node-2.json", secret: "s".repeat(32) },
        ],
      },
    },
  });
  assert.equal(withSecretInline.success, false, "a secret belongs in the credential file, not here");
});

void test("fleet config accepts declared roles and crews while keeping rows strict", () => {
  const input = validConfigInput();
  const legacy = { nodeId: "legacy", credentialPath: "/credentials/legacy.json" };
  const director = { nodeId: "director", credentialPath: "/credentials/director.json", role: "director", crew: "ops" };
  const fleet = { machines: [legacy, director], crews: [{ id: "ops", repositories: ["example/repo"] }] };
  const parse = (registry: unknown) => configSchema.safeParse({ ...input, sidecar: { ...input.sidecar, fleet: registry } });
  const config = parse(fleet);
  assert.equal(config.success, true);
  assert.deepEqual(config.data?.sidecar.fleet?.machines, [legacy, director]);
  for (const row of [{ ...director, extra: true }, { ...director, role: "member" }, { ...director, crew: "absent" }, { ...legacy, crew: "ops" }]) {
    assert.equal(parse({ ...fleet, machines: [row] }).success, false);
  }
});

void test("the fleet state path defaults under the state home, not beside the config file", () => {
  assert.equal(resolveFleetStatePath("/var/lib/cairn/second-sidecar.json", { XDG_STATE_HOME: "/state-home", HOME: "/home/operator" }), "/var/lib/cairn/second-sidecar.json");
  assert.equal(
    resolveFleetStatePath(undefined, { XDG_STATE_HOME: "/state-home", HOME: "/home/operator" }),
    join("/state-home", "cairn", "fleet-revocation.json"),
  );
  assert.equal(
    resolveFleetStatePath(undefined, { HOME: "/home/operator" }),
    join("/home/operator", ".local", "state", "cairn", "fleet-revocation.json"),
  );
  // An empty variable is an unset one, the same reading resolveConfigFilePath already gives it.
  assert.equal(
    resolveFleetStatePath(undefined, { XDG_STATE_HOME: "", HOME: "/home/operator" }),
    join("/home/operator", ".local", "state", "cairn", "fleet-revocation.json"),
  );
});

void test("the task ledger path defaults under the same state home convention", () => {
  assert.equal(
    resolveTaskLedgerPath({ XDG_STATE_HOME: "/state-home", HOME: "/home/operator" }),
    join("/state-home", "cairn", "tasks.sqlite"),
  );
  assert.equal(
    resolveTaskLedgerPath({ HOME: "/home/operator" }),
    join("/home/operator", ".local", "state", "cairn", "tasks.sqlite"),
  );
});

void test("a relative fleet state path is refused rather than resolved against the working directory", () => {
  assert.throws(
    () => resolveFleetStatePath("state/fleet.json", { HOME: "/home/operator" }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigResolutionError);
      assert.match(error.message, /must be an absolute path/u);
      return true;
    },
  );
  assert.throws(
    () => resolveFleetStatePath(undefined, { XDG_STATE_HOME: "state-home" }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigResolutionError);
      assert.match(error.message, /XDG_STATE_HOME/u);
      return true;
    },
  );
});

void test("the canonical corpus node parses when named and stays absent rather than defaulted", () => {
  const configInput = validConfigInput();
  const named = configSchema.safeParse({ ...configInput, corpus: { canonicalNodeId: "node-1" } });
  assert.equal(named.success ? named.data.corpus.canonicalNodeId : "parse failed", "node-1");
  const unnamed = configSchema.safeParse(configInput);
  assert.equal(unnamed.success ? unnamed.data.corpus.canonicalNodeId : "parse failed", undefined);
  assert.equal(
    configSchema.safeParse({ ...configInput, corpus: { canonicalNodeId: "" } }).success,
    false,
  );
});

void test("protected corpus prefixes are optional and keep the corpus config strict", () => {
  const input = validConfigInput();
  assert.equal(configSchema.parse(input).corpus.protectedPrefixes, undefined);
  for (const protectedPrefixes of [[], ["private", "notes/confidential"]]) {
    assert.deepEqual(configSchema.parse({ ...input, corpus: { protectedPrefixes } }).corpus.protectedPrefixes, protectedPrefixes);
  }
  for (const corpus of [{ protectedPrefixes: [""] }, { protectedPrefixes: [5] }, { protectedPrefixes: [], unknown: true }]) {
    assert.equal(configSchema.safeParse({ ...input, corpus }).success, false);
  }
  for (const prefix of ["/private", "notes\\private", "./private", "notes/../private", "notes//private",
    "notes./private", "notes /private", "private ", "private/", "notes/\u0001private"]) {
    assert.equal(configSchema.safeParse({ ...input, corpus: { protectedPrefixes: [prefix] } }).success, false, prefix);
  }
});

function withHerdrSession(
  session: string | undefined,
  stateFeedUrl: string,
  clientSocketUrl: string,
): CairnConfigInput {
  const configInput = validConfigInput();
  return {
    ...configInput,
    daemon: { ...configInput.daemon, stateFeedUrl, ...(session === undefined ? {} : { session }) },
    connector: {
      ...configInput.connector!,
      daemon: { ...configInput.connector!.daemon, clientSocketUrl },
    },
  };
}

function issueMessages(result: ReturnType<typeof configSchema.safeParse>): string {
  return result.success ? "" : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n");
}

void test("a configured herdr session parses when both daemon sockets sit in that session's directory", () => {
  const parsed = configSchema.safeParse(withHerdrSession(
    "cairn-headless",
    "unix:///herdr/sessions/cairn-headless/api-socket",
    "unix:///herdr/sessions/cairn-headless/client-socket",
  ));
  assert.equal(parsed.success, true, issueMessages(parsed));
  assert.equal(parsed.success ? parsed.data.daemon.session : "parse failed", "cairn-headless");
  const windowsLayout = configSchema.safeParse(withHerdrSession(
    "cairn-headless",
    "unix:///C:/herdr/sessions/cairn-headless/api-socket",
    "unix:///C:%5Cherdr%5Csessions%5Ccairn-headless%5Cclient-socket",
  ));
  assert.equal(windowsLayout.success, true, issueMessages(windowsLayout));
});

void test("a configured herdr session refuses a daemon socket from any other session, naming the key", () => {
  const defaultFeed = configSchema.safeParse(withHerdrSession(
    "cairn-headless",
    "unix:///herdr/api-socket",
    "unix:///herdr/sessions/cairn-headless/client-socket",
  ));
  assert.equal(defaultFeed.success, false);
  assert.match(
    issueMessages(defaultFeed),
    /^daemon\.stateFeedUrl: daemon\.stateFeedUrl is a socket of herdr's default session, but daemon\.session selects herdr session "cairn-headless"/mu,
  );
  const otherClient = configSchema.safeParse(withHerdrSession(
    "cairn-headless",
    "unix:///herdr/sessions/cairn-headless/api-socket",
    "unix:///herdr/sessions/operator/client-socket",
  ));
  assert.equal(otherClient.success, false);
  assert.match(
    issueMessages(otherClient),
    /^connector\.daemon\.clientSocketUrl: connector\.daemon\.clientSocketUrl is a socket of herdr session "operator", but daemon\.session selects herdr session "cairn-headless"/mu,
  );
});

void test("an unset herdr session selects herdr's default session and refuses a named session's sockets", () => {
  const defaultSockets = configSchema.safeParse(withHerdrSession(
    undefined,
    "unix:///herdr/api-socket",
    "unix:///herdr/client-socket",
  ));
  assert.equal(defaultSockets.success, true, issueMessages(defaultSockets));
  assert.equal(defaultSockets.success ? defaultSockets.data.daemon.session : "parse failed", undefined);
  const namedFeed = configSchema.safeParse(withHerdrSession(
    undefined,
    "unix:///herdr/sessions/operator/api-socket",
    "unix:///herdr/client-socket",
  ));
  assert.equal(namedFeed.success, false);
  assert.match(
    issueMessages(namedFeed),
    /^daemon\.stateFeedUrl: daemon\.stateFeedUrl is a socket of herdr session "operator", but daemon\.session selects herdr's default session/mu,
  );
});

void test("a herdr session name must be a plain name, and the default session is selected by leaving it unset", () => {
  const defaultSockets = [
    "unix:///herdr/api-socket",
    "unix:///herdr/client-socket",
  ] as const;
  const namedDefault = configSchema.safeParse(withHerdrSession("default", ...defaultSockets));
  assert.equal(namedDefault.success, false);
  assert.match(issueMessages(namedDefault), /leave daemon\.session unset to select herdr's default session/u);
  for (const session of ["", "../escape", "has space"]) {
    const refused = configSchema.safeParse(withHerdrSession(session, ...defaultSockets));
    assert.equal(refused.success, false, session);
    assert.match(issueMessages(refused), /daemon\.session must be a herdr session name/u, session);
  }
});

void test("a daemon socket whose decoded path holds a dot segment is refused, because the kernel resolves it past the session check", () => {
  const encodedDotSockets = [
    "unix:///herdr/sessions/operator/%2e%2fapi-socket",
    "unix:///herdr/sessions/%2e%2e%2fapi-socket",
    "unix:///herdr/sessions/hl/%2e%2e%2foperator/api-socket",
  ] as const;
  for (const socketUrl of encodedDotSockets) {
    for (const session of [undefined, "hl", "operator"]) {
      const viaFeed = configSchema.safeParse(withHerdrSession(session, socketUrl, "unix:///herdr/client-socket"));
      assert.equal(viaFeed.success, false, `${socketUrl} as the feed with ${String(session)}`);
      assert.match(
        issueMessages(viaFeed),
        /^daemon\.stateFeedUrl: daemon\.stateFeedUrl must name the socket by its plain path, with no "\." or "\.\." segment/mu,
        `${socketUrl} as the feed with ${String(session)}`,
      );
      const viaClient = configSchema.safeParse(withHerdrSession(session, "unix:///herdr/api-socket", socketUrl));
      assert.equal(viaClient.success, false, `${socketUrl} as the client socket with ${String(session)}`);
      assert.match(
        issueMessages(viaClient),
        /^connector\.daemon\.clientSocketUrl: connector\.daemon\.clientSocketUrl must name the socket by its plain path, with no "\." or "\.\." segment/mu,
        `${socketUrl} as the client socket with ${String(session)}`,
      );
    }
  }
});

void test("the sessions directory is matched without regard to case, because a case-insensitive filesystem dials it either way", () => {
  const upperCaseMarker = configSchema.safeParse(withHerdrSession(
    undefined,
    "unix:///herdr/Sessions/operator/api-socket",
    "unix:///herdr/SESSIONS/operator/client-socket",
  ));
  assert.equal(upperCaseMarker.success, false);
  assert.match(issueMessages(upperCaseMarker), /^daemon\.stateFeedUrl: daemon\.stateFeedUrl is a socket of herdr session "operator"/mu);
  assert.match(issueMessages(upperCaseMarker), /^connector\.daemon\.clientSocketUrl: connector\.daemon\.clientSocketUrl is a socket of herdr session "operator"/mu);
  const configuredMatch = configSchema.safeParse(withHerdrSession(
    "operator",
    "unix:///herdr/Sessions/operator/api-socket",
    "unix:///herdr/sessions/operator/client-socket",
  ));
  assert.equal(configuredMatch.success, true, issueMessages(configuredMatch));
});

void test("a Windows named pipe loads with daemon.session unset, because the dot in its device prefix is not a path segment", () => {
  // Built as production builds them: the URL's own leading slash stands in for the path's first one.
  const pipeUrl = (pipePath: string): string => `unix:///${encodeURIComponent(pipePath.slice(1))}`;
  const namedPipes = [
    socketFixtureAddress("win32", "C:/fixture-socket").socketUrl,
    pipeUrl("\\\\.\\pipe\\herdr"),
    pipeUrl("//./PIPE/herdr-client"),
  ];
  for (const pipeUrl of namedPipes) {
    const parsed = configSchema.safeParse(withHerdrSession(undefined, pipeUrl, pipeUrl));
    assert.equal(parsed.success, true, `${pipeUrl}: ${issueMessages(parsed)}`);
  }
});

void test("a dot segment after a named pipe's device prefix is still refused", () => {
  for (const pipePath of ["//./pipe/herdr/../other", "\\\\.\\pipe\\.\\herdr"]) {
    const refused = configSchema.safeParse(withHerdrSession(
      undefined,
      `unix:///${encodeURIComponent(pipePath.slice(1))}`,
      "unix:///herdr/client-socket",
    ));
    assert.equal(refused.success, false, pipePath);
    assert.match(issueMessages(refused), /no "\." or "\.\." segment/u, pipePath);
  }
});

function withRelay(modelRelay: unknown): CairnConfigInput {
  return { ...validConfigInput(), modelRelay } as CairnConfigInput;
}

void test("an omitted relay balancers list defaults to Claude and Codex", () => {
  assert.deepEqual(configSchema.parse(withRelay(BASE_RELAY)).modelRelay?.balancers, ["claude", "codex"]);
});

void test("relay config accepts Gemini and refuses unknown balancer IDs", () => {
  assert.deepEqual(configSchema.parse(withRelay({ ...BASE_RELAY, balancers: ["gemini"] })).modelRelay?.balancers, ["gemini"]);
  for (const balancers of [["muse"], [], ["gemini", "gemini"], null]) {
    assert.deepEqual(configSchema.safeParse(withRelay({ ...BASE_RELAY, balancers })).error?.issues[0]?.path.slice(0, 2),
      ["modelRelay", "balancers"]);
  }
});

const VALID_MODEL_GATEWAY = {
  mode: "client",
  relayUrl: "wss://example.test",
  clientKeyPath: "/home/operator/.cairn/gateway-client-key",
  claude: { port: 18456, caCertPath: "/home/operator/.cairn/teamclaude-ca.pem" },
  codex: { port: 18455 },
} as const;

function withModelGateway(modelGateway: unknown): CairnConfigInput {
  const input = validConfigInput();
  return { ...input, connector: { ...input.connector, modelGateway } } as CairnConfigInput;
}

for (const missing of ["claude", "codex"] as const) {
  void test(`a gateway config accepts a fleet without ${missing}`, () => {
    const gateway = { ...VALID_MODEL_GATEWAY, [missing]: undefined };
    assert.equal(configSchema.safeParse(withModelGateway(gateway)).success, true);
  });
}

void test("a gateway config naming both routes loads with both", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-config-gateway-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  await writeFile(configPath, JSON.stringify(withModelGateway(VALID_MODEL_GATEWAY)), "utf8");
  try {
    const gateway = (await loadConfig({ configPath })).connector?.modelGateway;
    assert.deepEqual(gateway?.claude, VALID_MODEL_GATEWAY.claude);
    assert.deepEqual(gateway?.codex, VALID_MODEL_GATEWAY.codex);
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("the model gateway block refuses a bad relay URL, a relative path, shared ports, no balancer and stray keys", () => {
  for (const block of [
    { ...VALID_MODEL_GATEWAY, mode: "both" },
    { ...VALID_MODEL_GATEWAY, relayUrl: "https://example.test" },
    { ...VALID_MODEL_GATEWAY, relayUrl: "wss://user:pass@example.test" },
    { ...VALID_MODEL_GATEWAY, relayUrl: "wss://example.test/?key=1" },
    { ...VALID_MODEL_GATEWAY, clientKeyPath: "gateway-client-key" },
    { ...VALID_MODEL_GATEWAY, claude: { port: 18456, caCertPath: "ca.pem" } },
    { ...VALID_MODEL_GATEWAY, codex: { port: 18456 } },
    { ...VALID_MODEL_GATEWAY, codex: { port: 0 } },
    { ...VALID_MODEL_GATEWAY, claude: undefined, codex: undefined },
    { ...VALID_MODEL_GATEWAY, clientKey: "inline-secret" },
    { ...VALID_MODEL_GATEWAY, codex: { port: 18455, host: "0.0.0.0" } },
  ]) assert.equal(configSchema.safeParse(withModelGateway(block)).success, false, JSON.stringify(block));
});

void test("Gemini reserves a listener port only when configured and cannot share another balancer port", () => {
  const gemini = { port: 18317 };
  const block = { ...VALID_MODEL_GATEWAY, gemini };
  const connector = configSchema.parse(withModelGateway(block)).connector!;
  assert.deepEqual(gatewayListenerPorts({ connector }, false), [18456, 18455, 18317]);
  const onlyGemini = configSchema.parse(withModelGateway({ ...block, claude: undefined, codex: undefined })).connector!;
  assert.deepEqual(gatewayListenerPorts({ connector: onlyGemini }, false), [18317]);
  assert.deepEqual(gatewayListenerPorts({ modelRelay: { balancers: ["gemini"] } }, true), [3456, 2455, 1455, 8317]);
  const original = configSchema.parse(withModelGateway(VALID_MODEL_GATEWAY)).connector!;
  assert.deepEqual(gatewayListenerPorts({ connector: original }, false), [18456, 18455]);
  assert.deepEqual(gatewayListenerPorts({ modelRelay: { balancers: ["claude", "codex"] } }, true), [3456, 2455, 1455]);
  for (const port of [0, 65536, 18456, 18455]) {
    assert.equal(configSchema.safeParse(withModelGateway({ ...block, gemini: { port } })).success, false);
  }
});

void test("only the gateway machine names a Docker endpoint, and only an authenticated ssh one", () => {
  const gateway = { ...VALID_MODEL_GATEWAY, mode: "gateway" };
  assert.equal(configSchema.parse(withModelGateway({ ...gateway, dockerHost: "ssh://cairn@gateway-guest:2222" })).connector?.modelGateway?.dockerHost, "ssh://cairn@gateway-guest:2222");
  for (const block of [
    { ...VALID_MODEL_GATEWAY, dockerHost: "ssh://cairn@gateway-guest" },
    ...["tcp://localhost:2375", "ssh://gateway-guest", "ssh://cairn:secret@gateway-guest", "ssh://-oProxyCommand@gateway-guest",
      "ssh://cairn@-oProxyCommand=x", "ssh://cairn@gateway-guest/run/docker-socket", "unix:///run/docker-socket"].map((dockerHost) => ({ ...gateway, dockerHost })),
  ]) assert.equal(configSchema.safeParse(withModelGateway(block)).success, false, JSON.stringify(block));
});

void test("the gateway's codex-lb image is one full image ID, on a machine in any gateway mode", () => {
  const imageId = `sha256:${"a1".repeat(32)}`;
  const withImage = (codexGatewayImage: unknown, modelGateway?: unknown) => {
    const input = validConfigInput();
    return configSchema.safeParse({ ...input, connector: { ...input.connector, ...(modelGateway === undefined ? {} : { modelGateway }), codexGatewayImage } });
  };
  for (const modelGateway of [undefined, VALID_MODEL_GATEWAY, { ...VALID_MODEL_GATEWAY, mode: "gateway" }]) {
    assert.equal(withImage(imageId, modelGateway).data?.connector?.codexGatewayImage, imageId, JSON.stringify(modelGateway));
  }
  for (const refused of ["", "codex-lb:main-5b4b395", "sha256:5b4b395ef897", imageId.slice("sha256:".length), imageId.toUpperCase(),
    `${imageId}0`, `codex-lb@${imageId}`, `${imageId}\n`, null, [imageId]]) {
    assert.deepEqual(withImage(refused).error?.issues.map(({ path }) => path), [["connector", "codexGatewayImage"]], JSON.stringify(refused));
  }
});

void test("yo adapter accepts either key and enforces role, relay URL and port constraints", () => {
  for (const [key, block] of [["yoAdapter", undefined], ["yoAdapter", reviewProvider], ["yoAdapter", reviewClient], ["reviewGateway", reviewProvider], ["reviewGateway", reviewClient]] as const) {
    const { connector } = configSchema.parse(withReviewGateway(block, key));
    assert.deepEqual(connector?.yoAdapter, block);
    assert.equal(Object.hasOwn(connector!, "reviewGateway"), false);
  }
  assert.throws(() => configSchema.parse(withReviewGateway(reviewProvider, "reviewGateway", reviewClient)), /connector\.yoAdapter/u);
  for (const block of [
    {}, { ...reviewProvider, role: "both" }, { ...reviewProvider, listenPort: 43188 },
    { ...reviewClient, adapterPort: 43187 }, { ...reviewClient, secret: "inline" },
    { ...reviewClient, listenPort: 0 }, { ...reviewClient, listenPort: 65_536 },
    { ...reviewProvider, adapterPort: 1.5 }, { ...reviewProvider, adapterPort: "43187" },
    { ...reviewClient, relayUrl: "malformed" }, { ...reviewClient, relayUrl: "https://127.0.0.1" },
    { ...reviewClient, relayUrl: "wss://user:pass@127.0.0.1" },
    { ...reviewClient, relayUrl: "wss://127.0.0.1/?token=test" },
    { ...reviewProvider, adapterPort: VALID_MODEL_GATEWAY.claude.port },
    { ...reviewClient, listenPort: VALID_MODEL_GATEWAY.codex.port },
  ]) assert.equal(configSchema.safeParse(withReviewGateway(block, "yoAdapter")).success, false, JSON.stringify(block));
  const input = validConfigInput();
  input.connector!.yoAdapter = { ...reviewClient, role: "client" };
  assert.deepEqual(configSchema.parse(input).connector?.yoAdapter, reviewClient);
  input.connector!.providerUsage = { claude: { port: reviewClient.listenPort } };
  assert.equal(configSchema.safeParse(input).success, false);
});

const usageCodex = { port: 19455, guestPasswordPath: join(tmpdir(), "guest.json") };

function assertGeminiPortCollision(overrides: Partial<NonNullable<CairnConfigInput["connector"]>>, path: string[]): void {
  const input = withModelGateway(VALID_MODEL_GATEWAY);
  const connector = { ...input.connector!, ...overrides };
  assert.equal(configSchema.safeParse({ ...input, connector }).success, true);
  const modelGateway = { ...VALID_MODEL_GATEWAY, gemini: { port: 18317 } };
  const reading = configSchema.safeParse({ ...input, connector: { ...connector, modelGateway } });
  assert.deepEqual(reading.error?.issues.map(issue => issue.path), [["connector", ...path]]);
}

void test("the yo provider adapter port cannot share the Gemini gateway port", () => {
  assertGeminiPortCollision({ yoAdapter: { ...reviewProvider, role: "provider", adapterPort: 18317 } }, ["yoAdapter", "adapterPort"]);
});

void test("the yo client listener cannot share the Gemini gateway port", () => {
  assertGeminiPortCollision({ yoAdapter: { ...reviewClient, role: "client", listenPort: 18317 } }, ["yoAdapter", "listenPort"]);
});

void test("the Claude usage reader cannot use the Gemini relay client port", () => {
  assertGeminiPortCollision({ providerUsage: { claude: { port: 18317 } } }, ["providerUsage", "claude", "port"]);
});

void test("the Codex usage reader cannot use the Gemini relay client port", () => {
  assertGeminiPortCollision({ providerUsage: { codex: { ...usageCodex, port: 18317 } } }, ["providerUsage", "codex", "port"]);
});

void test("usage sources resolve managed, explicit, disabled and removed settings independently", () => {
  const managed = { mode: "managed" } as const;
  const off = { mode: "off" } as const;
  const explicit = { mode: "explicit", nodeId: "native-codex" } as const;
  const baseline = validConfigInput();
  for (const [providerUsage, modelRelay, expected] of [
    [{ claude: explicit, codex: explicit }, { ...BASE_RELAY, balancers: ["claude"] }, ["gateway-machine", "native-codex"]],
    [{ claude: managed, codex: managed }, { ...BASE_RELAY, balancers: ["claude"] }, ["gateway-machine", undefined]],
    [{ claude: managed, codex: explicit }, undefined, [undefined, "native-codex"]],
    [{ claude: off, codex: off }, BASE_RELAY, [undefined, undefined]],
    [undefined, undefined, [undefined, undefined]],
  ] as const) {
    const config = configSchema.parse({ ...baseline, modelRelay, sidecar: { ...baseline.sidecar, providerUsage } });
    assert.deepEqual(configModule.DEFAULT_MODEL_BALANCER_IDS.map((provider) => configModule.getProviderUsageSourceNodeId(config, provider)), expected);
    assert.deepEqual(configModule.getLocalProviderUsage(config), {});
  }
});

void test("usage readers reject every relay client port and reuse the key only on the managed Claude port", () => {
  const usage = { claude: { port: VALID_MODEL_GATEWAY.claude.port }, codex: usageCodex };
  const withRoutes = (mode: string, providerUsage: configModule.LocalProviderUsage = usage) => {
    const input = withModelGateway({ ...VALID_MODEL_GATEWAY, mode });
    return { ...input, connector: { ...input.connector, providerUsage } };
  };
  const parsed = (input: unknown) => configModule.getLocalProviderUsage(configSchema.parse(input));
  assert.deepEqual(parsed(withRoutes("gateway", {})), { claude: { ...usage.claude, keyPath: VALID_MODEL_GATEWAY.clientKeyPath } });
  const native = { port: 19456, keyPath: join(tmpdir(), "proxy-key") };
  assert.deepEqual(parsed(withRoutes("client", { ...usage, claude: native })), { ...usage, claude: native });
  assert.deepEqual(parsed(withRoutes("gateway", { ...usage, claude: { port: native.port } })), parsed(withRoutes("gateway")));
  assert.throws(() => parsed(withRoutes("gateway", { ...usage, claude: { ...native, keyPath: VALID_MODEL_GATEWAY.clientKeyPath } })), /only be used on the managed Claude port/u);
  assert.throws(() => parsed(withRoutes("gateway", { ...usage, claude: { port: usage.codex.port } })), /each usage reader needs its own port/iu);
  assert.throws(() => parsed(withRoutes("gateway", { codex: { ...usage.codex, port: usage.claude.port } })), /each usage reader needs its own port/iu);
  for (const provider of configModule.DEFAULT_MODEL_BALANCER_IDS) {
    for (const { port } of [VALID_MODEL_GATEWAY.claude, VALID_MODEL_GATEWAY.codex]) {
      const localUsage = { ...usage, claude: native, [provider]: { ...usage[provider], port } };
      assert.deepEqual(configSchema.safeParse(withRoutes("client", localUsage)).error?.issues.map(({ path }) => path), [["connector", "providerUsage", provider, "port"]]);
    }
  }
});
void test("usage config errors name missing and malformed keys", () => {
  const input = validConfigInput();
  const raw = { ...input, sidecar: { ...input.sidecar, providerUsage: { claude: { mode: "explicit" }, codex: { mode: "other" } } },
    connector: { ...input.connector, providerUsage: { claude: { keyPath: "relative" }, codex: { port: 0 } } } };
  assert.throws(() => configModule.parseExistingConfig(JSON.stringify(raw), "usage-fixture.json"), (error: unknown) => {
    assert.ok(error instanceof ConfigResolutionError);
    assert.match(error.message, /usage-fixture\.json.*missing required keys:.*; invalid keys:/u);
    assert.deepEqual(error.issues.map(({ path }) => path).sort(), ["connector.providerUsage.claude.keyPath", "connector.providerUsage.claude.port",
      "connector.providerUsage.codex.guestPasswordPath", "connector.providerUsage.codex.port", "sidecar.providerUsage.claude.nodeId", "sidecar.providerUsage.codex.mode"]);
    return true;
  });
  for (const malformed of [{ port: undefined }, { guestPasswordPath: undefined }, { guestPasswordPath: "relative" }, { approvedDisplayLabels: [] }]) {
    assert.equal(configSchema.safeParse({ ...input, connector: { ...input.connector, providerUsage: { codex: { ...usageCodex, ...malformed } } } }).success, false);
  }
});

void test("CAI-5500: two Linear connections need a workspace each, and the two must differ", () => {
  const configInput = validConfigInput();
  const connection = (workspace?: string) => ({ tokenPath: "/keys/linear.key", pullRequestConnectionId: "github-work", ...(workspace === undefined ? {} : { workspace }) });
  const paths = (connections: Record<string, object>) => {
    const parsed = configSchema.safeParse({ ...configInput, sidecar: { ...configInput.sidecar, linear: { connections } } });
    return parsed.success ? [] : parsed.error.issues.map(({ path }) => path.join("."));
  };
  assert.deepEqual(paths({ personal: connection("home"), work: connection() }), ["sidecar.linear.connections.work.workspace"]);
  assert.deepEqual(paths({ personal: connection("home"), work: connection("home") }), ["sidecar.linear.connections.work.workspace"]);
  assert.deepEqual(paths({ personal: connection("home"), work: connection("acme") }), []);
  assert.deepEqual(paths({ personal: connection() }), [], "one connection needs no workspace");
});

void test("a Linear refresh interval past what a timer holds is refused, and the largest one it holds is kept", () => {
  const configInput = validConfigInput();
  const withInterval = (refreshIntervalSeconds: number) => configSchema.safeParse({ ...configInput, sidecar: { ...configInput.sidecar, linear: { connections: {
    "linear-work": { tokenPath: "/keys/linear.key", pullRequestConnectionId: "github-work", refreshIntervalSeconds },
  } } } });
  const monthlySeconds = 30 * 24 * 60 * 60;
  assert.equal(withInterval(monthlySeconds).success, false);
  assert.equal(withInterval(2_147_483).success, true);
});

void test("a Linear mirror block is strict: unknown states and fields, empty status IDs and a repeated project are refused at load", () => {
  const configInput = validConfigInput();
  const paths = (mirror: object) => {
    const parsed = configSchema.safeParse({ ...configInput, sidecar: { ...configInput.sidecar, linear: { connections: {
      "linear-work": { tokenPath: "/keys/linear.key", pullRequestConnectionId: "github-work", mirror },
    } } } });
    return parsed.success ? [] : parsed.error.issues.map(({ path }) => path.slice(4).join("."));
  };
  const valid = { projects: ["tracked-work"], statuses: { "in-progress": "status-started", done: "status-done" } };
  assert.deepEqual(paths(valid), []);
  assert.deepEqual(paths({ ...valid, statuses: { shipped: "status-done" } }), ["mirror.statuses"]);
  assert.deepEqual(paths({ ...valid, statuses: { done: " " } }), ["mirror.statuses.done"]);
  assert.deepEqual(paths({ ...valid, projects: ["tracked-work", "tracked-work"] }), ["mirror.projects"]);
  assert.deepEqual(paths({ ...valid, healths: {} }), ["mirror"]);
});

void test("an invalid sidecar.webhooks block never fails the root config", () => {
  const configInput = validConfigInput();
  const parsed = configSchema.safeParse({ ...configInput, sidecar: { ...configInput.sidecar, webhooks: { port: "not a port", bindHost: "0.0.0.0" } } });
  assert.equal(parsed.success, true);
});

void test("HOST_INSTALL_COMPLETION defines exact completion requirements for every host mode", () => {
  const expected = {
    local: {
      requiredServices: ["sidecar", "herdr", "connector"],
      requiresCloudflared: false,
      requiresCloudflareCleanup: false,
      requiredSetupParts: ["install", "agents"],
      expectedAccessVerification: "local",
    },
    "web-address": {
      requiredServices: ["sidecar", "herdr", "connector", "tunnel"],
      requiresCloudflared: true,
      requiresCloudflareCleanup: true,
      requiredSetupParts: ["install", "connect", "agents"],
      expectedAccessVerification: "on",
    },
  } as const;
  assert.deepEqual(Object.keys(HOST_INSTALL_COMPLETION).sort(), ["local", "web-address"]);
  assert.deepEqual([...HOST_INSTALL_MODES], ["local", "web-address"]);
  assert.deepEqual(expectedHostCompletion("local"), expected.local);
  assert.deepEqual(expectedHostCompletion("web-address"), expected["web-address"]);
});

void test("hostInstallMode reads only sidecar.hostMode and never tunnel.name or missing hostnames", () => {
  const existing = configSchema.parse(validConfigInput());
  assert.equal(hostInstallMode(existing), "web-address");
  const unconnectedWebAddress = configSchema.parse({
    ...validConfigInput(),
    sidecar: { ...validConfigInput().sidecar, access: undefined },
    tunnel: { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER },
  });
  assert.equal(hostInstallMode(unconnectedWebAddress), "web-address");
  const localWithCustomTunnel = configSchema.parse({
    ...validConfigInput(),
    sidecar: { ...validConfigInput().sidecar, hostMode: "local", access: undefined },
    tunnel: { name: "custom-tunnel-name" },
  });
  assert.equal(hostInstallMode(localWithCustomTunnel), "local");
});

void test("sidecar.hostMode local refuses contradicting hostnames, tunnel fields and Access, naming both", () => {
  const base = {
    ...validConfigInput(),
    sidecar: { ...validConfigInput().sidecar, hostMode: "local" as const, access: undefined },
    tunnel: { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER },
  };
  assert.equal(configSchema.safeParse(base).success, true);
  const domain = ["example", "test"].join(".");
  const browserHost = `browser.${domain}`;
  const uplinkHost = `uplink.${domain}`;
  const relayHost = `relay.${domain}`;
  const webhookHost = `hooks.${domain}`;
  const cases = [
    [["sidecar", "bindHost"], { ...base, sidecar: { ...base.sidecar, bindHost: "0.0.0.0" } }, "0.0.0.0"],
    [["sidecar", "fleet", "uplink", "bindHost"], { ...base, sidecar: { ...base.sidecar, fleet: { ...base.sidecar.fleet!, uplink: { ...base.sidecar.fleet!.uplink!, bindHost: "0.0.0.0" } } } }, "0.0.0.0"],
    [["connector", "uplink", "bindHost"], { ...base, connector: { ...base.connector!, uplink: { ...base.connector!.uplink, bindHost: "0.0.0.0" } } }, "0.0.0.0"],
    [["tunnel", "browserHostname"], { ...base, tunnel: { ...base.tunnel, browserHostname: browserHost } }, browserHost],
    [["tunnel", "uplinkHostname"], { ...base, tunnel: { ...base.tunnel, uplinkHostname: uplinkHost } }, uplinkHost],
    [["tunnel", "relayHostname"], { ...base, tunnel: { ...base.tunnel, relayHostname: relayHost } }, relayHost],
    [["tunnel", "webhookHostname"], { ...base, tunnel: { ...base.tunnel, webhookHostname: webhookHost } }, webhookHost],
    [["tunnel", "id"], { ...base, tunnel: { ...base.tunnel, id: "00000000-0000-4000-8000-000000000001" } }, undefined],
    [["tunnel", "credentialsFile"], { ...base, tunnel: { ...base.tunnel, credentialsFile: "/tmp/tunnel.json" } }, undefined],
    [["sidecar", "access"], { ...base, sidecar: { ...base.sidecar, access: validConfigInput().sidecar.access } }, undefined],
  ] as const;
  for (const [path, candidate, hostname] of cases) {
    const field = path.join(".");
    const pattern = new RegExp(
      `sidecar\\.hostMode "local".*${escapeRegExp(field)}${hostname === undefined ? "" : `.*${escapeRegExp(hostname)}`}`,
      "u",
    );
    const parsed = configSchema.safeParse(candidate);
    assert.equal(parsed.success, false, field);
    assert.match(issueMessages(parsed), pattern, field);
    assert.throws(() => configModule.parseExistingConfig(JSON.stringify(candidate), "local-contradiction.json"), pattern, field);
  }
});

void test("buildHostInstallConfig for a local host writes a valid localhost config without hostnames", () => {
  const root = join(tmpdir(), "cairn-local-host-config");
  const raw = buildHostInstallConfig({
    hostMode: "local",
    nodeId: "local-host",
    reviewResearchHostNodeId: "local-host",
    environment: { HOME: root },
    repositoryRoot: root,
    nodeProgram: process.execPath,
    connectorLabel: `${HOST_INSTALL_SERVICE_PREFIX}connector`,
    ports: { sidecar: 9420, uplink: 9422 },
  });
  const parsed = configSchema.parse(raw);
  assert.equal(hostInstallMode(parsed), "local");
  assert.deepEqual(parsed.sidecar.allowedOrigins, ["http://localhost:9420"]);
  assert.equal(configuredPageOrigin(parsed.sidecar, parsed.tunnel.browserHostname), "http://localhost:9420");
  assert.equal(parsed.sidecar.access, undefined);
  assert.deepEqual(parsed.tunnel, { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER });
});
