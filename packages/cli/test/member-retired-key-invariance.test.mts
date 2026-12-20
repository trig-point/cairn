import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { fleetModeRecordPath, readFleetModeRecord } from "@cairn/sidecar/registry-install";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { legacyMemberText, memberObservation, memberRerun, retiredMemberFixture, RETIRED_VALUE_SENTINEL } from "./member-retired-key-fixture.mts";

void test("content-changing and follow-up overlays preserve the legacy value and copy each prior file", async () => {
  const fixture = await retiredMemberFixture();
  try {
    const baseline = await memberObservation(fixture);
    const legacyText = '{"synthetic":"' + RETIRED_VALUE_SENTINEL + '","lossy":1e400}';
    const prior = legacyMemberText(baseline.text, legacyText);
    await writeFile(fixture.paths.configPath, prior, { mode: 0o600 });
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "next-host", modelGateway: {
      mode: "gateway", gatewayNodeId: "next-host", relayUrl: "wss://localhost:18444", balancers: ["codex"],
    } };
    const outcome = await runMemberInstall({ ...memberRerun, allowBypass: false }, fixture.context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const after = await memberObservation(fixture);
    assert.ok(after.text.endsWith(`"agentRuntimeCredentials": ${legacyText}\n}\n`));
    const config = after.effective as import("@cairn/contract/config").CairnConfigInput;
    assert.equal(config.connector?.allowBypass, false);
    assert.equal(config.corpus?.canonicalNodeId, "next-host");
    assert.equal(config.corpus?.authoringRoot, undefined);
    assert.equal(config.corpus?.databasePath, undefined);
    assert.equal(config.connector?.modelGateway?.mode, "client");
    const mode = readFleetModeRecord(fleetModeRecordPath(config.connector.paths.stateRoot));
    assert.ok(mode.kind === "record" && mode.record.mode === "gateway");
    assert.equal(mode.record.gatewayNodeId, "next-host");
    assert.equal(config.connector?.modelGateway?.relayUrl, "wss://localhost:18444");
    for (const [index, bytes] of baseline.materials.entries()) assert.equal(after.materials[index]?.equals(bytes), true, "active material bytes changed");
    const copies = fixture.output.filter(line => line.startsWith("Saved previous config: ")).map(line => line.slice("Saved previous config: ".length));
    assert.equal(copies.length, 2);
    assert.equal(await readFile(copies[0]!, "utf8"), prior);
    const firstPass = await readFile(copies[1]!, "utf8");
    assert.ok(firstPass.endsWith(`"agentRuntimeCredentials": ${legacyText}\n}\n`));
    const firstConfig = JSON.parse(firstPass) as typeof config;
    assert.equal(firstConfig.connector?.allowBypass, false);
    assert.equal(firstConfig.corpus?.canonicalNodeId, "host-node");
    assert.notEqual(after.record.memberApplication?.configDigest, baseline.record.memberApplication?.configDigest);
    assert.notEqual(after.record.services["cairn.connector"]?.appliedDigest, baseline.record.services["cairn.connector"]?.appliedDigest);
    const calls = fixture.launchctl.calls.length;
    fixture.output.length = 0;
    assert.equal((await runMemberInstall(memberRerun, fixture.context)).status, "written");
    assert.deepEqual(await memberObservation(fixture), after);
    assert.equal(fixture.launchctl.calls.slice(calls).some(call => ["bootstrap", "bootout"].includes(call[1]!)), false);
    assert.equal(fixture.output.some(line => line.startsWith("Saved previous config:")), false);
    assert.equal(JSON.stringify({ outcome, output: fixture.output, warnings: fixture.warnings, record: after.record }).includes(RETIRED_VALUE_SENTINEL), false);
    assert.equal((await checkSetupMember(memberRerun, fixture.context, new AbortController().signal)).state, "done-and-ours");
  } finally { await fixture.close(); }
});
