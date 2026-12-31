import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DesignDecisionTicketState } from "@cairn/contract";
import { designDecisionNotices } from "../src/design-decision-notices.ts";
import type { CheckedDesignDecision } from "../src/design-decision-store.ts";
import type { NoticeReceipts } from "../src/router/report-prompts.ts";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { notFound } from "./tracked-work-linear-fake.mts";

void test("director notices batch linked tickets and rearm only after confirmed open work", async context => {
  const folder = mkdtempSync(join(tmpdir(), "design-notices-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const entry = (id: string, tickets: string[]): CheckedDesignDecision => ({ entry: {
    id, tickets, words: "Operator words", covers: "test", proof: "test", node: "host",
    receipt: { kind: "none", reason: "test", conversation: "test" }, writtenAt: "date", saidAt: "date",
  }, check: { result: "found" } });
  const decisions = [entry("first", ["CAI-1", "CAI-2"]), entry("second", ["CAI-1", "CAI-3"]), entry("empty", [])];
  let state: DesignDecisionTicketState = "unread", fail = false, directorFails = false;
  const calls: string[][] = [], sent: { text: string; receipts: NoticeReceipts }[] = [], errors: unknown[] = [];
  const driver = new LinearDriver({ connectionId: "linear", connection: { reviewStates: {}, pullRequestConnectionId: "github", refreshIntervalSeconds: 900 },
    keySource: () => Promise.resolve({ kind: "key", key: "fixture" }), quota: new LinearQuota(() => new Date()),
    fetchRequest: (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") assert.fail("Expected a JSON request body");
      const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, string> };
      assert.match(query, /query DecisionTicketStates\(/u);
      const keys = Object.values(variables), problems: object[] = [];
      calls.push(keys);
      const data = Object.fromEntries(keys.map((key, index) => {
        const alias = `issue${index}`;
        if (key === "CAI-3") { problems.push(notFound(alias)); return [alias, null]; }
        const current = key === "CAI-1" ? state : "canceled";
        return [alias, current === "unread" ? null : { trashed: false, state: { type: current === "done" ? "completed" : current === "open" ? "started" : current } }];
      }));
      return Promise.resolve(Response.json({ data, ...(problems.length ? { errors: problems } : {}) }));
    },
  });
  const make = () => designDecisionNotices({
    statePath: join(folder, "state"), decisions: () => ({ kind: "read", decisions }),
    director: () => { if (directorFails) throw new Error("Director read failed"); return { nodeId: "host", sessionId: "director", occurrenceId: "one" }; },
    reports: { submitNotice: (_target, text, receipts) => {
      if (fail) throw new Error("Queue failed");
      assert.ok(receipts);
      sent.push({ text, receipts });
    } }, diagnostics: error => errors.push(error),
  });
  let notices = make();
  const poll = () => notices(() => ({ scope: { holder: "linear", context: "test" }, reader: driver }), new AbortController().signal);
  await poll();
  assert.deepEqual(calls[0], ["CAI-1", "CAI-2", "CAI-3"]);
  state = "done"; await poll();
  assert.equal(sent.length, 0);
  state = "canceled"; fail = true; await poll(); fail = false;
  assert.equal(errors.length, 2);
  await Promise.all([poll(), poll()]);
  assert.deepEqual(sent.map(({ text }) => text), [
    'Automated notice: nobody builds this design decision ("first").',
    'Automated notice: nobody builds this design decision ("second").',
  ]);
  directorFails = true; assert.equal(sent[0]!.receipts.wanted?.(), false); directorFails = false;
  assert.equal(errors.length, 3);
  assert.equal(sent[0]!.receipts.wanted?.(), true);
  await poll(); assert.equal(sent.length, 2);
  sent[0]!.receipts.written();
  sent[1]!.receipts.settled("not-written");
  await poll(); assert.equal(sent.length, 3);
  sent[2]!.receipts.settled("possibly-written");
  state = "unread"; await poll();
  state = "canceled"; await poll(); assert.equal(sent.length, 3);
  notices = make();
  await poll(); assert.match(sent[3]!.text, /"second"/u); assert.equal(sent.length, 4);
  sent[3]!.receipts.settled("possibly-written");
  state = "open"; await poll();
  state = "canceled"; await poll(); assert.equal(sent.length, 6);
});
