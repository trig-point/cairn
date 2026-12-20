import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { clientKeyPath, memberGatewayBlock } from "../src/fleet-model-gateway.ts";
import type { MemberInstallRecord } from "../src/member-install-types.ts";

export const RETIRED_VALUE_SENTINEL = "retired-fixture-canary-3082";
export const memberRerun = { role: "member" as const, overwrite: false };
export const legacyValueTexts = [undefined, "{}", "null", "true", "1.50", "-0", "1e400", "12345678901234567890",
  JSON.stringify(RETIRED_VALUE_SENTINEL), JSON.stringify({ syntheticToken: RETIRED_VALUE_SENTINEL })] as const;

export function legacyMemberText(effectiveText: string, legacyText: string | undefined): string {
  if (legacyText === undefined) return effectiveText;
  const closing = effectiveText.lastIndexOf("}");
  assert.ok(closing >= 0);
  return `${effectiveText.slice(0, closing).trimEnd()},\n  "${RETIRED_AGENT_CREDENTIALS_KEY}": ${legacyText}\n}${effectiveText.slice(closing + 1)}`;
}

export async function retiredMemberFixture() {
  const fixture = await memberFixture();
  try {
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
    const installed = await runMemberInstall(memberRequest, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
    config.corpus!.canonicalNodeId = "host-node";
    delete config.corpus!.authoringRoot;
    delete config.corpus!.databasePath;
    config.connector!.modelGateway = memberGatewayBlock({ kind: "client", relayUrl: "wss://localhost:18443", gatewayNodeId: "host-node", balancers: ["codex"] }, fixture.paths.cairnState);
    const gatewayKey = clientKeyPath(fixture.paths.cairnState);
    await mkdir(dirname(gatewayKey), { recursive: true, mode: 0o700 });
    await writeFile(gatewayKey, "synthetic-gateway-key-3082", { mode: 0o600 });
    await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    const settled = await runMemberInstall(memberRerun, fixture.context);
    assert.equal(settled.status, "written", settled.status === "refused" ? settled.reason : "");
    fixture.output.length = 0; fixture.warnings.length = 0;
    return { ...fixture, gatewayKey };
  } catch (error) { await fixture.close(); throw error; }
}

export type RetiredMemberFixture = Awaited<ReturnType<typeof retiredMemberFixture>>;

export async function memberObservation(fixture: RetiredMemberFixture) {
  const text = await readFile(fixture.paths.configPath, "utf8");
  const effective = JSON.parse(text) as Record<string, unknown>;
  delete effective[RETIRED_AGENT_CREDENTIALS_KEY];
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as MemberInstallRecord;
  const materials = await Promise.all([fixture.paths.credentialPath, fixture.gatewayKey].map(path => readFile(path)));
  return { text, effective, record, materials };
}
