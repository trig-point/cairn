import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage, parseServerMessage, type CorpusPromoteMessage } from "@cairn/contract";
import type { Deadline } from "@cairn/herdr-client";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { CorpusInboxHandler, type CorpusInboxHandlerOptions } from "../src/corpus-inbox/index.ts";

const request: CorpusPromoteMessage = {
  type: "corpus.promote", requestId: "promote-1", nodeId: "canonical",
  stagedRelativePath: "_inbox/notes/standup.md",
};
const operator = { ownerId: "operator@cairn.invalid", operatorAccess: { email: "operator@cairn.invalid", expiresAt: Number.POSITIVE_INFINITY, assertion: "signed" } };
const promoted = { outcome: "promoted", promoted: {
  stagedRelativePath: request.stagedRelativePath, promotesTo: "notes/standup.md",
  stagedCleanupFailed: false, lockReleaseFailed: false,
} };
type DispatchCall = {
  nodeId: string; sessionNodeId: string; action: string; payload: Record<string, unknown>; deadline: Deadline; mutation: boolean;
};

function world(options: Partial<CorpusInboxHandlerOptions> = {}) {
  const calls: DispatchCall[] = [];
  const timers = new Set<{ at: number; callback: () => void }>();
  const authority = { dispatch: (
    nodeId: string, caller: { sessionKey: { nodeId: string } }, action: string, payload: Record<string, unknown>,
    dispatchOptions: { deadline: Deadline; mutation: boolean },
  ) => {
    calls.push({ nodeId, sessionNodeId: caller.sessionKey.nodeId, action, payload, ...dispatchOptions });
    return { kind: "dispatched", settled: Promise.resolve({
      settlement: { outcome: "ok", result: promoted }, provenance: "not-applicable",
    }) };
  } } as unknown as MachineAuthorityRegistry;
  const handler = new CorpusInboxHandler({
    authority, canonicalNodeId: "canonical", capabilitiesFor: () => ["corpus.inbox", "corpus.promote", "corpus.discard"],
    isConnectedFor: () => true, callDeadlineMs: 30_000, clock: () => 0,
    timer: (callback, delayMs) => {
      const timer = { at: delayMs, callback };
      timers.add(timer);
      return () => { timers.delete(timer); };
    }, ...options,
  });
  return { handler, calls, timers };
}

void test("promotion sends only the canonical mutation with the full request budget", async () => {
  const fixture = world();
  const reply = parseServerMessage(await fixture.handler.handle(request, operator));
  assert.equal(reply.type, "corpus.promoted");
  assert.deepEqual(fixture.calls.map(({ nodeId, action, payload, mutation, deadline }) => ({ nodeId, action, payload, mutation, at: deadline.atMs })), [
    { nodeId: "canonical", action: "corpus.promote", payload: {
      stagedRelativePath: request.stagedRelativePath, allowWipe: false, researchOverride: null,
    }, mutation: true, at: 30_000 },
  ]);
  assert.equal(fixture.timers.size, 0);
});

void test("browser evidence is ignored", async () => {
  const fixture = world();
  const browserRequest = parseClientMessage({ ...request, researchEvidence: { kind: "passed", reply: { kind: "fake" } } });
  assert.ok(browserRequest.type === "corpus.promote");
  assert.equal("researchEvidence" in browserRequest, false);
  await fixture.handler.handle(browserRequest, operator);
  await fixture.handler.handle({ ...browserRequest, requestId: "retry" }, operator);
  assert.equal(fixture.calls.some((call) => "researchEvidence" in call.payload), false);
});
