import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { classifyMemberHandoffConfig } from "../src/member-handoff-config.ts";
import { renderMemberConfig } from "../src/member-config-render.ts";
import { legacyMemberText, legacyValueTexts, memberObservation, retiredMemberFixture } from "./member-retired-key-fixture.mts";

void test("rendered output preserves legacy source text across effective changes and reaches a fixed point", async () => {
  const fixture = await retiredMemberFixture();
  try {
    const { text, effective } = await memberObservation(fixture);
    const config = effective as CairnConfigInput;
    config.connector!.allowBypass = !config.connector!.allowBypass;
    const expected = JSON.parse(serializeConfig(config, fixture.paths.configPath)) as unknown;
    const check = (legacyText: string | undefined) => {
      const prior = legacyMemberText(text, legacyText);
      const rendered = renderMemberConfig(config, prior, fixture.paths.configPath);
      const parsed = JSON.parse(rendered) as Record<string, unknown>;
      delete parsed[RETIRED_AGENT_CREDENTIALS_KEY];
      assert.deepEqual(parsed, expected);
      if (legacyText !== undefined) assert.ok(rendered.endsWith(`"agentRuntimeCredentials": ${legacyText}\n}\n`));
      assert.equal(renderMemberConfig(config, rendered, fixture.paths.configPath), rendered);
    };
    for (const legacyText of legacyValueTexts) check(legacyText);
    fc.assert(fc.property(fc.jsonValue(), value => check(JSON.stringify(value))), { numRuns: 100 });
    assert.equal(renderMemberConfig(config, undefined, fixture.paths.configPath), serializeConfig(config, fixture.paths.configPath));
  } finally { await fixture.close(); }
});

void test("handoff accepts an inert legacy fleet and refuses a stopped host's registry", async () => {
  const fixture = await retiredMemberFixture();
  try {
    const { effective } = await memberObservation(fixture);
    const config = effective as CairnConfigInput;
    const uplink = "wss://127.0.0.1:18443/connector";
    config.connector!.uplink.url = uplink;
    config.sidecar.fleet = { machines: [] };
    const classify = () => classifyMemberHandoffConfig(legacyMemberText(JSON.stringify(config), "{}"),
      fixture.context.environment, config.daemon.nodeId, uplink);
    const accepted = await classify();
    assert.deepEqual(accepted.config.sidecar.fleet, { machines: [] });
    assert.deepEqual(accepted.hostExclusion.hostPorts, [config.sidecar.port, config.connector!.uplink.port]);
    config.connector!.uplink.bindHost = "0.0.0.0";
    await assert.rejects(classify, /Cannot exclude local host ownership/u);
    config.sidecar.fleet.uplink = { bindHost: "127.0.0.1", port: 19443 };
    assert.deepEqual((await classify()).hostExclusion.hostPorts, [config.sidecar.port, 19443]);
    config.notifications = { hostNodeId: config.daemon.nodeId, bindHost: [10, 0, 0, 208].join("."), port: 8791, stateDirectory: fixture.paths.cairnState,
      ntfy: { serverUrl: "https://127.0.0.1", topic: "fixture", token: "fixture-token".repeat(3) },
      sources: { email: "email-secret".repeat(3), slack: "slack-secret".repeat(3), discord: "discord-secret".repeat(3) } };
    await assert.rejects(classify, /Cannot exclude local host ownership/u);
    delete config.notifications;
    config.sidecar.fleet.crews = [{ id: "ops", repositories: ["example/repo"] }];
    await assert.rejects(classify, /Cannot exclude local host ownership/u);
    delete config.sidecar.fleet.crews;
    config.sidecar.fleet.machines = [{ nodeId: config.daemon.nodeId, credentialPath: config.connector!.uplink.credentialPath, role: "member" }];
    await assert.rejects(classify, /Cannot exclude local host ownership/u);
    config.sidecar.fleet.machines = [];
    config.sidecar.fleet.statePath = fixture.paths.recordPath + ".external-fleet";
    await assert.rejects(classify, /Cannot exclude local host ownership/u);
  } finally { await fixture.close(); }
});
