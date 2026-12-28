import assert from "node:assert/strict";
import test from "node:test";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

import { museTuple, withMuseSession } from "../src/muse-session-stamp.ts";

const CONVERSATION = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const row = (agent: string) => ({ agent, terminal_id: "term-1", agent_session: null }) as unknown as RawAgentSnapshot;

void test("only a Muse row takes the proven session, and taking it twice changes nothing", () => {
  const muse = withMuseSession(row("muse"), () => CONVERSATION);
  assert.deepEqual(muse.agent_session, { agent: "muse", source: "herdr:muse", kind: "id", value: CONVERSATION });
  assert.deepEqual(museTuple(CONVERSATION), muse.agent_session);
  assert.deepEqual(withMuseSession(muse, () => CONVERSATION), muse);
  assert.equal(withMuseSession(muse, () => null).agent_session, null, "a proven absence");
  assert.equal(withMuseSession(muse, () => undefined), muse, "no reading leaves the row");
  const codex = row("codex");
  assert.equal(withMuseSession(codex, () => CONVERSATION), codex);
});
