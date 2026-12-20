import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { machineSubprotocols } from "@cairn/contract/fleet";
import type { CredentialAuthority, FollowerAdmission } from "../src/follower.ts";
import { authenticateUpgrade } from "../src/upgrade.ts";

void test("one machine secret in the subprotocol authenticates, and every other shape is unknown without asking the authority", () => {
  const asked: string[] = [];
  const admitted: FollowerAdmission = { kind: "admitted", nodeId: "node", credentialGeneration: 4 };
  const authority: CredentialAuthority = { admit: (secret) => (asked.push(secret), admitted), standing: () => "admitted", onChange: () => undefined };
  const present = (headers: Readonly<Record<string, string>>): FollowerAdmission => authenticateUpgrade({ headers } as unknown as IncomingMessage, authority);
  const [marker, token] = machineSubprotocols("the-secret");
  assert.deepEqual(present({ "sec-websocket-protocol": `${marker}, ${token}` }), admitted);
  assert.deepEqual(asked, ["the-secret"]);
  asked.length = 0;
  for (const headers of [
    {}, { authorization: "Bearer x", "sec-websocket-protocol": `${marker}, ${token}` }, { "sec-websocket-protocol": token ?? "" },
    { "sec-websocket-protocol": `${marker}, ${marker}, ${token}` }, { "sec-websocket-protocol": `${marker}, ${token}, ${token}` }, { "sec-websocket-protocol": marker ?? "" },
  ]) assert.deepEqual(present(headers), { kind: "unknown" }, JSON.stringify(headers));
  assert.deepEqual(asked, []);
});
