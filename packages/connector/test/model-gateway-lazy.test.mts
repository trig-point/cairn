import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { FakeBalancers, SteppedClock } from "./support/gateway-balancers.mts";
import { fixtureWindowsPrivacy, makePrivateFixtureDirectory, privateFixtureTest, profileScratchParent } from "./support/native-private-fixture.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

void privateFixtureTest("default connector startup and legacy key actions work without HOME or Gemini modules", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cairn-gateway-lazy-", profileScratchParent());
  context.after(async () => { await rm(root, { recursive: true, force: true }); });
  const names = { claude: "gw-teamclaude", codex: "gw-codex-lb" };
  const fake = new FakeBalancers(names);
  const loaded = new Set<string>();
  const tracking = registerHooks({ load(url, options, next) { loaded.add(url); return next(url, options); } });
  const home = process.env.HOME;
  const stateHome = process.env.XDG_STATE_HOME;
  delete process.env.HOME;
  process.env.XDG_STATE_HOME = root;
  try {
    await import("../src/bin.ts");
    const { ModelGateway } = await import("../src/model-gateway/index.ts");
    const gateway = new ModelGateway({ config: { mode: "gateway", relayUrl: "wss://" + ["relay", "example", "test"].join("."),
      clientKeyPath: join(root, "client-key"), claude: { port: 3456, caCertPath: join(root, "ca.pem") }, codex: { port: 2455 } },
    secret: GATEWAY_KEY_PLACEHOLDER_PREFIX, nodeId: "gateway", stateRoot: join(root, "member-state", "connector"), claudeHome: root,
    clock: new SteppedClock(), windowsPrivacy: fixtureWindowsPrivacy, onDiagnostic: () => {},
    keyAdmin: { docker: fake.docker, probes: fake.probes, containers: names } });
    const issued = await gateway.keys.issue("alpha");
    assert.equal(issued.kind, "ok");
    assert.deepEqual(await gateway.keys.reconcile(["gateway", "alpha"], 1).then(result => result.kind === "ok" && result.value.expected), ["claude", "codex"]);
    assert.deepEqual([...loaded].filter(url => /\/(?:cliproxy-[^/]+\.(?:ts|js)$|(?:bcryptjs|yaml)\/|app-agent\/supervisor\.(?:ts|js)$)/u.test(url)), []);
    await mkdir(join(root, "cairn"), { recursive: true });
    await writeFile(join(root, "cairn", "install-record.json"), JSON.stringify({ version: 1, modelGateway: { balancers: ["claude"], resources: [
      { kind: "container", name: "cliproxyapi", image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, containerId: "a".repeat(64),
        volume: "cliproxyapi-data", created: true, ports: [8317] },
    ] } }));
    const scoped = await gateway.keys.reconcile(["gateway", "alpha"], 2);
    assert.ok(scoped.kind === "ok" && scoped.value.expected?.includes("gemini"));
    assert.equal(scoped.value.gemini?.available, false);
  } finally {
    tracking.deregister();
    if (home !== undefined) process.env.HOME = home;
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
  }
});
