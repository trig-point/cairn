import assert from "node:assert/strict";
import test from "node:test";

import {
  changedFieldsHoldUnsentWork,
  noteChangedField,
  noteFieldFocus,
  reloadForBuild,
  resetChangedFields,
  type UpdateReload,
} from "../src/app/updateReload.ts";
import { ComposerDrafts } from "../src/features/agent/composerDrafts.ts";
import { AnswerStateStore } from "../src/features/answer/state.ts";
import { DraftImageList, hasDraftImages } from "../src/features/send/draftImages.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { SpawnStateStore, emptySpawnDraft, readStoredSpawnDraft } from "../src/features/spawn/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { formatHostUpdateNotice, formatTransportNotice } from "../src/shared/fleet/transport.ts";
import {
  answerDraftKey,
  getAnswerDraft,
  getOperatorAskDraft,
  keepDrafts,
  resetKeptDrafts,
  setAnswerDraft,
  setOperatorAskDraft,
  takeDrafts,
} from "../src/shared/keptDrafts.ts";

function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    allText: () => [...values.values()].join("\n"),
  };
}

const fakePreviews = { create: () => "blob:test", revoke: () => undefined };
const stubField = (props: Readonly<{
  value?: string; defaultValue?: string; type?: string; tagName?: string;
  isConnected?: boolean; files?: { length: number }; form?: unknown; matching?: readonly string[];
}>) => ({
  value: props.value ?? "",
  defaultValue: props.defaultValue ?? "",
  type: props.type ?? "text",
  tagName: props.tagName ?? "INPUT",
  isConnected: props.isConnected ?? true,
  ...(props.files === undefined ? {} : { files: props.files }),
  ...(props.form === undefined ? {} : { form: props.form }),
  matches: (selector: string) => (props.matching ?? []).some((each) => selector.includes(each)),
});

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

void test("dropped answer, start and slash command reload the page and restore their text in the carried store", (context) => {
  context.after(() => { resetChangedFields(); resetKeptDrafts(); });
  resetChangedFields();
  resetKeptDrafts();
  const storage = memory();
  const sendStore = new SendStateStore();
  const answerStore = new AnswerStateStore();
  const spawnStore = new SpawnStateStore();
  const composers = new ComposerDrafts(() => new DraftImageList(fakePreviews));
  let reloads = 0;
  const page: UpdateReload = {
    storage,
    hasUncarriedWork: () => sendStore.hasPending() || answerStore.hasPending() || spawnStore.hasPending() || composers.holdsUncarried(sendStore),
    keepDrafts: (target) => composers.keep(target),
    reload: () => { reloads += 1; },
  };

  sendStore.begin({ requestId: "s1", kind: "prompt", nodeId: "m1", sessionId: "sess-1", text: "/compact" });
  answerStore.begin({ requestId: "a1", nodeId: "m1", sessionId: "sess-1", agentId: "ag-1", questionId: "q-1", answer: "option two" });
  spawnStore.begin({ ...emptySpawnDraft, machine: "m1", name: "lane-a", kind: "codex", workingDirectory: "/repo", ticket: "CAI-7340", paidKey: "secret-key", bypass: true, requestId: "sp1" });
  assert.equal(reloadForBuild("b1", page), false, "in-flight requests hold off reload while status is sent/pending");

  sendStore.markConnectionLost();
  answerStore.markConnectionLost();
  spawnStore.markConnectionLost();
  assert.equal(reloadForBuild("b1", page), true, "dropped requests return to the draft store and let the page reload");
  assert.equal(reloads, 1);
  assert.equal(storage.allText().includes("secret-key"), false, "paidKey is never written to storage");

  // Simulate page load reading the one carried store once.
  resetKeptDrafts();
  const afterReload = new ComposerDrafts(() => new DraftImageList(fakePreviews));
  afterReload.restore(storage);
  assert.equal(afterReload.draftFor({ machine: "m1", paneId: "p1", id: "ag-1", sessionId: "sess-1" }).text, "/compact");
  assert.equal(getAnswerDraft(answerDraftKey("m1", "sess-1", "q-1")), "option two");
  assert.deepEqual(readStoredSpawnDraft(storage), {
    machine: "m1", name: "lane-a", kind: "codex", model: "", effort: "",
    workingDirectory: "/repo", parentAgentId: null, parentNodeId: null, ticket: "CAI-7340",
  });
});

void test("a settled prompt on another agent, a lost-photo note, and a saved template name never stop the reload", async (context) => {
  context.after(() => { resetChangedFields(); resetKeptDrafts(); });
  resetChangedFields();
  resetKeptDrafts();
  const storage = memory();
  const sendStore = new SendStateStore();
  const composers = new ComposerDrafts(() => new DraftImageList(fakePreviews));
  const draft = composers.draftFor({ machine: "m1", paneId: "p1", id: "t1" });
  draft.photoLost = true;
  draft.held = [{ requestId: "p1", text: "hello", route: "prompt", drafts: [] }];
  sendStore.begin({ requestId: "p1", kind: "prompt", nodeId: "m1", sessionId: "s1", text: "hello" });
  sendStore.receive({ type: "prompt.accepted", requestId: "p1", nodeId: "m1", sessionId: "s1", epoch: 1, startedBy: "working" });
  assert.equal(composers.holdsUncarried(sendStore), false, "settled held prompt and lost-photo note do not block reload");

  // Template name typed, then cleared back to empty after saving; pre-filled field reset to initial value; closed form unmounted.
  const templateField = stubField({ value: "", defaultValue: "" });
  noteFieldFocus(templateField);
  templateField.value = "m5-dev";
  noteChangedField(templateField);
  assert.equal(changedFieldsHoldUnsentWork(), true);
  templateField.value = "";
  assert.equal(changedFieldsHoldUnsentWork(), false, "saved template name cleared to empty stops nothing");

  const renameField = stubField({ value: "agent-1", defaultValue: "agent-1" });
  noteFieldFocus(renameField);
  renameField.value = "agent-2";
  noteChangedField(renameField);
  assert.equal(changedFieldsHoldUnsentWork(), true);
  renameField.value = "agent-1";
  assert.equal(changedFieldsHoldUnsentWork(), false, "resetting a field to its initial value stops nothing");

  const closedFormField = stubField({ value: "half typed", isConnected: true });
  noteChangedField(closedFormField);
  closedFormField.isConnected = false;
  assert.equal(changedFieldsHoldUnsentWork(), false, "a closed form no longer stops reload");

  // An attached picture in DraftImageList blocks reload until disposed.
  const images = new DraftImageList(fakePreviews, () => Promise.resolve({
    id: "img-1", name: "shot.png", imageType: "png", byteLength: 10, previewUrl: "blob:test", data: "AA==",
  }));
  context.after(() => images.dispose());
  await images.add([new Blob([new Uint8Array(10)], { type: "image/png" })]);
  assert.equal(hasDraftImages(), true);
  let reloads = 0;
  const page: UpdateReload = {
    storage,
    hasUncarriedWork: () => hasDraftImages() || composers.holdsUncarried(sendStore),
    keepDrafts: (target) => composers.keep(target),
    reload: () => { reloads += 1; },
  };
  assert.equal(reloadForBuild("b2", page), false, "attached picture blocks reload");
  images.dispose();
  assert.equal(hasDraftImages(), false);
  assert.equal(reloadForBuild("b2", page), true);
  assert.equal(reloadForBuild("b2", page), false, "same build never loops");
  assert.equal(reloads, 1);
});

void test("a typed answer while the question box is away and a picked operator-ask option survive reload, while passwords never enter storage", (context) => {
  context.after(() => { resetChangedFields(); resetKeptDrafts(); });
  resetChangedFields();
  resetKeptDrafts();
  const storage = memory();
  let reloads = 0;
  const page: UpdateReload = {
    storage,
    hasUncarriedWork: () => false,
    keepDrafts: (target) => keepDrafts(target),
    reload: () => { reloads += 1; },
  };

  // Password field holds off reload and its value is never written into storage.
  const password = stubField({ type: "password", value: "my-passphrase-value" });
  noteChangedField(password);
  assert.equal(reloadForBuild("b3", page), false, "a password field counts as unsent work");
  keepDrafts(storage);
  assert.equal(storage.allText().includes("my-passphrase-value"), false, "password text is never written to storage");
  password.value = "";

  // File input with a picked file holds off reload until cleared.
  const fileInput = stubField({ type: "file", files: { length: 1 }, matching: ["[data-carried-draft]"] });
  noteChangedField(fileInput);
  assert.equal(reloadForBuild("b3", page), false, "a picked file blocks reload even inside a carried form");
  fileInput.files = { length: 0 };

  // Typed answer while question box is away (unmounted) + operator ask picked option without text both survive reload.
  const key = answerDraftKey("m1", "s1", "q-away");
  setAnswerDraft(key, "use plan B");
  setOperatorAskDraft("ask-42", { reply: "", option: { choice: "Approve", updatedAt: "2026-01-01T00:00:00.000Z" } });
  assert.equal(reloadForBuild("b3", page), true);
  assert.equal(reloads, 1);

  resetKeptDrafts();
  takeDrafts(storage);
  assert.equal(getAnswerDraft(key), "use plan B", "typed answer survives reload even while question box was away");
  assert.deepEqual(getOperatorAskDraft("ask-42"), { reply: "", option: { choice: "Approve", updatedAt: "2026-01-01T00:00:00.000Z" } });
});

void test("half-written composer text and its terminal are kept for the page that loads next, and read once", (context) => {
  context.after(() => resetKeptDrafts());
  resetKeptDrafts();
  const storage = memory();
  keepDrafts(storage, [
    { paneKey: "m p", text: "not sent yet", route: "claude", terminalId: "terminal", occurrenceIds: ["one"] },
    { paneKey: "m q", text: "", route: null },
  ]);
  assert.deepEqual(takeDrafts(storage).composers, [
    { paneKey: "m p", text: "not sent yet", route: "claude", terminalId: "terminal", occurrenceIds: ["one"] },
  ]);
  assert.deepEqual(takeDrafts(storage).composers, []);
});
