import assert from "node:assert/strict";
import test from "node:test";

import { createBuildRevisionRunner, type BuildRevisionCheckResult } from "../src/app/buildRevision.ts";
import { reloadForBuild, type UpdateReload } from "../src/app/updateReload.ts";
import { keepDraftTexts, takeDraftTexts } from "../src/features/agent/keptDrafts.ts";
import { AnswerStateStore } from "../src/features/answer/state.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { SpawnStateStore, emptySpawnDraft } from "../src/features/spawn/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { formatHostUpdateNotice, formatTransportNotice } from "../src/shared/fleet/transport.ts";
import { hasUnsentWork, registerUnsentWork } from "../src/shared/unsentWork.ts";

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

void test("an update notice replaces the lost connection words until the host answers again", () => {
  const timers: { milliseconds: number; run: () => void }[] = [];
  const source = new LiveFleetSource({ after: (milliseconds, run) => { timers.push({ milliseconds, run }); return () => undefined; } });
  const said = () => formatTransportNotice(source.snapshot().transport);
  source.setTransportState("live");
  source.receive({ type: "update.notice", state: "begins", usualSeconds: 150 });
  assert.equal(said(), "Updating, back in about 3 minutes");
  source.setTransportState("down", "socket closed");
  assert.equal(said(), "Updating, back in about 3 minutes");
  assert.equal(timers[0]?.milliseconds, 225_000);
  timers[0]?.run();
  assert.equal(said(), "Updating, taking longer than usual");
  source.setTransportState("live");
  assert.equal(said(), null);
  source.setTransportState("down");
  assert.match(said() ?? "", /^transport down since/u, "a loss without an update reads as before");

  source.receive({ type: "update.notice", state: "begins", usualSeconds: 20 });
  assert.equal(said(), "Updating, back in about 1 minute");
  source.receive({ type: "update.notice", state: "begins" });
  assert.equal(said(), "Updating");
  source.receive({ type: "update.notice", state: "ended" });
  assert.match(said() ?? "", /^transport down since/u);
});

void test("expired sign-in and version mismatch replace an active update notice with the real reason", () => {
  const unauth = { state: "unauthenticated" as const, since: "2026-01-01T00:00:00.000Z", reason: "Sign-in expired", update: { late: false, usualSeconds: 120 } };
  assert.equal(formatHostUpdateNotice(unauth), null, "unauthenticated never formats as Updating");
  assert.match(formatTransportNotice(unauth) ?? "", /transport unauthenticated.*Sign-in expired/u);

  for (const [code, message, expected] of [
    ["unauthorized", "Sign-in expired", /transport unauthenticated.*refused this sign-in/u],
    ["version-mismatch", "Protocol version mismatch", /transport down.*Protocol version mismatch/u],
  ] as const) {
    const sent: string[] = [];
    let closed = 0;
    const source = new LiveFleetSource({ onProtocolError: () => undefined, after: () => () => undefined });
    source.setTransportState("live");
    source.receive({ type: "update.notice", state: "begins", usualSeconds: 120 });
    source.setTransportState("down");
    const bridge = createLiveFleetSocketBridge(source, {
      sendRef: { current: (payload) => { sent.push(payload); return true; } },
      closeForReconnectRef: { current: () => undefined },
      closeRef: { current: () => { closed += 1; } },
    });
    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    const hello = JSON.parse(sent[0] ?? "{}") as { requestId?: string };
    bridge.callbacks.onMessage({ data: JSON.stringify({ type: "error", requestId: hello.requestId, code, message }) } as MessageEvent);
    assert.equal(closed, 1);
    assert.equal(formatHostUpdateNotice(source.snapshot().transport), null, `${code} clears the update notice`);
    assert.match(formatTransportNotice(source.snapshot().transport) ?? "", expected);
  }
});

void test("the page reloads itself once for a build, and never over registered unsent work or dropped sends", (context) => {
  const storage = memory();
  let reloads = 0, kept = 0, askOptionPicked = true;
  const page: UpdateReload = { storage, keepDrafts: () => { kept += 1; }, reload: () => { reloads += 1; } };
  context.after(registerUnsentWork(() => askOptionPicked));
  assert.equal(reloadForBuild("b", page), false, "a picked ask option holds off reload");
  askOptionPicked = false;
  assert.equal(hasUnsentWork(), false, "clearing the form lets reload proceed");

  const sendStore = new SendStateStore();
  const answerStore = new AnswerStateStore();
  const spawnStore = new SpawnStateStore();
  const releaseStores = registerUnsentWork(() => sendStore.hasUnanswered() || answerStore.hasUnanswered() || spawnStore.hasUnanswered());
  context.after(releaseStores);
  sendStore.begin({ requestId: "p1", kind: "prompt", nodeId: "m", sessionId: "s", text: "hi" });
  sendStore.markConnectionLost();
  assert.equal(reloadForBuild("b", page), false, "a prompt whose connection dropped holds off reload");
  sendStore.reset();
  answerStore.begin({ requestId: "a1", nodeId: "m", sessionId: "s", agentId: "ag", questionId: "q1", answer: "yes" });
  answerStore.markConnectionLost();
  assert.equal(reloadForBuild("b", page), false, "an answer whose connection dropped holds off reload");
  answerStore.reset();
  spawnStore.begin({ ...emptySpawnDraft, machine: "m", name: "lane", kind: "codex", workingDirectory: "/repo", requestId: "sp1" });
  spawnStore.markConnectionLost();
  assert.equal(reloadForBuild("b", page), false, "a spawn whose connection dropped holds off reload");
  releaseStores();

  assert.equal(reloadForBuild("b", page), true);
  assert.equal(reloadForBuild("b", page), false, "the same build again does not loop");
  assert.equal(reloadForBuild("c", page), true);
  assert.deepEqual([reloads, kept], [2, 2]);
});

void test("a regular build check in flight at reconnect still reloads for the new build", async () => {
  const reloaded: string[] = [];
  let holdFirst: ((result: BuildRevisionCheckResult) => void) | undefined;
  let holdThird: ((result: BuildRevisionCheckResult) => void) | undefined;
  let calls = 0;
  const runner = createBuildRevisionRunner({
    check: () => (++calls === 2
      ? Promise.resolve({ kind: "update", revision: "rev-2" })
      : new Promise<BuildRevisionCheckResult>((resolve) => { if (calls === 1) holdFirst = resolve; else holdThird = resolve; })),
    onReconnectUpdate: (revision) => { reloaded.push(revision); return true; },
    onResult: () => undefined,
  });
  const firstRun = runner(false);
  void runner(true);
  holdFirst?.({ kind: "unavailable" });
  await firstRun;
  assert.deepEqual(reloaded, ["rev-2"], "the queued reconnect runs a fresh check and reloads");

  const secondRun = runner(false);
  void runner(true);
  holdThird?.({ kind: "update", revision: "rev-3" });
  await secondRun;
  assert.deepEqual(reloaded, ["rev-2", "rev-3"]);
});

void test("half-written composer text and its terminal are kept for the page that loads next, and read once", () => {
  const storage = memory();
  keepDraftTexts(storage, [{ paneKey: "m p", text: "not sent yet", route: "claude" }, { paneKey: "m q", text: "", route: null }],
    new Map([["m p", { terminalId: "terminal", occurrenceIds: new Set(["one"]) }]]));
  assert.deepEqual(takeDraftTexts(storage), [{ paneKey: "m p", text: "not sent yet", route: "claude", terminalId: "terminal", occurrenceIds: ["one"] }]);
  assert.deepEqual(takeDraftTexts(storage), []);
});
