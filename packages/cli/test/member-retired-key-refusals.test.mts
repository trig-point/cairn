import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { planMemberConfig } from "../src/member-install-config.ts";
import { resolveMemberContext } from "../src/install-member.ts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { treeBytes } from "./member-install-fixture.mts";
import { legacyMemberText, memberObservation, memberRerun, retiredMemberFixture, RETIRED_VALUE_SENTINEL } from "./member-retired-key-fixture.mts";

void test("member planning strips the entry and refuses escaped duplicates without changing the file", async () => {
  const fixture = await retiredMemberFixture();
  try {
    const text = await readFile(fixture.paths.configPath, "utf8");
    const prior = legacyMemberText(text, JSON.stringify(RETIRED_VALUE_SENTINEL));
    await writeFile(fixture.paths.configPath, prior, { mode: 0o600 });
    const problems: string[] = [];
    const plan = await planMemberConfig(memberRerun, resolveMemberContext(fixture.context), problems);
    assert.deepEqual(problems, []);
    assert.ok(plan !== undefined);
    assert.equal(Object.hasOwn(plan.config, "agentRuntimeCredentials"), false);
    assert.equal(plan.priorText, prior);
    const duplicate = prior.replace('"agentRuntimeCredentials":', '"agentRuntimeCredentia\\u006cs": null, "agentRuntimeCredentials":');
    await writeFile(fixture.paths.configPath, duplicate, { mode: 0o600 });
    const before = await treeBytes(fixture.root);
    const outcome = await runMemberInstall({ ...memberRerun, overwrite: true }, fixture.context);
    assert.equal(outcome.status, "refused");
    assert.match(outcome.status === "refused" ? outcome.reason : "", /member-config-invalid: retired key appears twice/u);
    assert.deepEqual(await treeBytes(fixture.root), before);
  } finally { await fixture.close(); }
});

void test("legacy data does not bypass schema, role, identity, path, encoding or credential refusals", async () => {
  const fixture = await retiredMemberFixture();
  try {
    const { text, effective } = await memberObservation(fixture);
    const parsed = JSON.parse(text) as { daemon: { nodeId: string }; connector: { uplink: { url: string; credentialPath: string } }; sidecar: object };
    const variants: (string | Buffer)[] = [
      legacyMemberText(text, JSON.stringify(RETIRED_VALUE_SENTINEL)).slice(0, -3),
      JSON.stringify({ ...effective, unknown: RETIRED_VALUE_SENTINEL, agentRuntimeCredentials: RETIRED_VALUE_SENTINEL }),
      legacyMemberText(JSON.stringify({ ...parsed, daemon: { ...parsed.daemon, nodeId: "different-node" } }), "null"),
      legacyMemberText(JSON.stringify({ ...parsed, connector: { ...parsed.connector, uplink: { ...parsed.connector.uplink, url: "wss://localhost:18445/connector" } } }), "null"),
      legacyMemberText(JSON.stringify({ ...parsed, connector: { ...parsed.connector, uplink: { ...parsed.connector.uplink, credentialPath: "/outside/credential" } } }), "null"),
      legacyMemberText(JSON.stringify({ ...parsed, sidecar: { ...parsed.sidecar, fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 8422 } } } }), "null"),
      Buffer.concat([Buffer.from(legacyMemberText(text, "null")), Buffer.from([0xff])]),
    ];
    for (const variant of variants) {
      await writeFile(fixture.paths.configPath, variant, { mode: 0o600 });
      const before = await treeBytes(fixture.root);
      const outcome = await runMemberInstall({ ...memberRerun, overwrite: true }, fixture.context);
      assert.equal(outcome.status, "refused");
      assert.equal(JSON.stringify(outcome).includes(RETIRED_VALUE_SENTINEL), false);
      assert.deepEqual(await treeBytes(fixture.root), before);
    }
    await writeFile(fixture.paths.configPath, legacyMemberText(text, "null"), { mode: 0o600 });
    await rm(fixture.paths.credentialPath);
    const before = await treeBytes(fixture.root);
    const outcome = await runMemberInstall(memberRerun, fixture.context);
    assert.match(outcome.status === "refused" ? outcome.reason : "", /credential-missing/u);
    assert.deepEqual(await treeBytes(fixture.root), before);
  } finally { await fixture.close(); }
});
