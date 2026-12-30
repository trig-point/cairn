import assert from "node:assert/strict";
import test from "node:test";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

import { museTuple, withMuseSession } from "../src/muse-session-stamp.ts";

const CONVERSATION = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const row = (agent: string) => ({ agent, terminal_id: "term-1", agent_session: null }) as unknown as RawAgentSnapshot;

void test("only a Muse row takes the proven session, and taking it twice changes nothing", () => {
  const bound = { kind: "bound", conversation: CONVERSATION } as const;
  const muse = withMuseSession(row("muse"), () => bound);
  assert.deepEqual(muse.agent_session, { agent: "muse", source: "herdr:muse", kind: "id", value: CONVERSATION });
  assert.deepEqual(museTuple(CONVERSATION), muse.agent_session);
  assert.deepEqual(withMuseSession(muse, () => bound), muse);
  assert.equal(withMuseSession(muse, () => ({ kind: "none" })).agent_session, null, "a proven absence");
  assert.equal(withMuseSession(row("muse"), () => ({ kind: "unproven" })).agent_session, undefined, "unproven omits the raw null");
  const codex = row("codex");
  assert.equal(withMuseSession(codex, () => bound), codex);
});
