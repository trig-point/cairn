import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

import { applyBuildRevisionResult, createBuildRevisionRunner, type BuildRevisionNoticeState } from "../src/app/buildRevision.ts";
import {
  isSomethingOpen,
  noteChangedField,
  noteFieldFocus,
  reloadForBuild,
  reloadWithDrafts,
  resetChangedFields,
  type UpdateReload,
} from "../src/app/updateReload.ts";
import { ComposerDrafts } from "../src/features/agent/composerDrafts.ts";
import { AnswerStateStore } from "../src/features/answer/state.ts";
import { DraftImageList, hasDraftImages } from "../src/features/send/draftImages.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { SpawnStateStore, emptySpawnDraft } from "../src/features/spawn/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { formatHostUpdateNotice, formatTransportNotice } from "../src/shared/fleet/transport.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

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
  timers.length = 0;
  source.receive({ type: "update.notice", state: "begins" });
  assert.equal(said(), "Updating");
  assert.equal(timers[0]?.milliseconds, 10 * 60 * 1_000, "unknown duration caps at ten minutes");
  timers[0]?.run();
  assert.match(said() ?? "", /^transport down since/u, "after ten minutes without the host, lost connection shows");
  source.receive({ type: "update.notice", state: "begins" });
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

void test("open work stops automatic reload with the banner visible, and settled work reloads by itself", async (context) => {
  context.after(() => resetChangedFields());
  resetChangedFields();
  const storage = memory();
  const sendStore = new SendStateStore();
  const answerStore = new AnswerStateStore();
  const spawnStore = new SpawnStateStore();
  const composers = new ComposerDrafts(() => new DraftImageList(fakePreviews));
  const isOpen = () => sendStore.hasPending() || answerStore.hasPending() || spawnStore.hasPending()
    || hasDraftImages() || composers.holdsUncarried(sendStore);
  let reloads = 0;
  let notice: BuildRevisionNoticeState = null;
  const page: UpdateReload = {
    storage,
    isOpen,
    keepDrafts: (target) => composers.keep(target),
    reload: () => { reloads += 1; },
  };
  const runner = createBuildRevisionRunner({
    check: () => Promise.resolve({ kind: "update", revision: "b1" }),
    onReconnectUpdate: (revision) => reloadForBuild(revision, page),
    onResult: (result) => { notice = applyBuildRevisionResult(notice, result); },
  });

  // Unsettled sends (sent, unknown, or refused held send), running/dropped starts, and attached pictures all stop reload.
  spawnStore.begin({ ...emptySpawnDraft, machine: "m1", name: "lane-a", kind: "codex", workingDirectory: "/repo", requestId: "sp1" });
  spawnStore.markConnectionLost();
  await runner(true);
  assert.equal(reloads, 0, "dropped start stops automatic reload");
  assert.deepEqual(notice, { revision: "b1", dismissed: false }, "banner stays visible when reload is held off");
  spawnStore.begin({ ...emptySpawnDraft, machine: "m1", name: "lane-a", kind: "codex", workingDirectory: "/repo", requestId: "sp2" });
  spawnStore.receive({ type: "error", requestId: "sp2", code: "validation-failed", message: "bad" });

  sendStore.begin({ requestId: "s1", kind: "prompt", nodeId: "m1", sessionId: "sess-1", text: "/compact" });
  assert.equal(isSomethingOpen(isOpen), true, "sent prompt stops reload");
  sendStore.markConnectionLost();
  assert.equal(isSomethingOpen(isOpen), true, "unknown prompt stops reload");
  sendStore.reset();

  answerStore.begin({ requestId: "a1", nodeId: "m1", sessionId: "sess-1", agentId: "ag-1", questionId: "q-1", answer: "option two" });
  assert.equal(isSomethingOpen(isOpen), true, "sent answer stops reload");
  answerStore.receive({ type: "question.answer.accepted", requestId: "a1", agentId: "ag-1", questionId: "q-1", outcome: "written" });
  assert.equal(isSomethingOpen(isOpen), false, "accepted answer stops blocking");
  const droppedAnswerStore = new AnswerStateStore();
  droppedAnswerStore.begin({ requestId: "a2", nodeId: "m1", sessionId: "sess-1", agentId: "ag-1", questionId: "q-2", answer: "option three" });
  droppedAnswerStore.markConnectionLost();
  assert.equal(isSomethingOpen(() => droppedAnswerStore.hasPending()), true, "unknown answer stops reload");

  const draft = composers.draftFor({ machine: "m1", paneId: "p1", id: "t1" });
  draft.photoLost = true;
  draft.held = [{ requestId: "p1", text: "hello", route: "prompt", drafts: [] }];
  sendStore.begin({ requestId: "p1", kind: "prompt", nodeId: "m1", sessionId: "s1", text: "hello" });
  sendStore.receive({ type: "error", requestId: "p1", code: "validation-failed", message: "refused" });
  assert.equal(isSomethingOpen(isOpen), true, "refused prompt not yet back in its box stops reload");
  sendStore.begin({ requestId: "p2", kind: "prompt", nodeId: "m1", sessionId: "s1", text: "ok" });
  sendStore.receive({ type: "prompt.accepted", requestId: "p2", nodeId: "m1", sessionId: "s1", epoch: 1, startedBy: "working" });
  draft.held = [{ requestId: "p2", text: "ok", route: "prompt", drafts: [] }];
  assert.equal(isSomethingOpen(isOpen), false, "settled held prompt and lost-photo note do not block reload");

  draft.text = "";
  draft.canceled = [{ sendId: "c-text", text: "keep across reload", route: "prompt", images: [] }];
  assert.equal(isSomethingOpen(isOpen), false, "text-only canceled message is carried by keep and restore");
  const keptStorage = memory();
  composers.keep(keptStorage);
  const restoredComposers = new ComposerDrafts(() => new DraftImageList(fakePreviews));
  restoredComposers.restore(keptStorage);
  assert.deepEqual(
    restoredComposers.draftFor({ machine: "m1", paneId: "p1", id: "t1" }).canceled,
    [{ sendId: "c-text", text: "keep across reload", route: "prompt", images: [] }],
  );
  draft.canceled = [{ sendId: "c-pic", text: "with pic", route: "prompt", images: ["data:image/png;base64,AA=="] }];
  assert.equal(isSomethingOpen(isOpen), true, "canceled message with a picture blocks automatic reload");
  composers.claim({ machine: "m1", paneId: "p1", id: "t1", occurrenceId: "occ-1" });
  composers.follow({
    agents: [],
    feeds: [{ machine: "m1", feed: "live", since: null }],
    departures: [{ machine: "m1", sessionId: "s1", agentId: "t1", occurrenceId: "occ-1", name: "a1", reason: "snapshot-absent", paneId: "p1" }],
    transport: { state: "live", since: null, reason: null },
  });
  assert.deepEqual(draft.canceled, [], "releasing the agent clears canceled entries and picture references");
  draft.canceled = [];

  const images = new DraftImageList(fakePreviews, () => Promise.resolve({
    id: "img-1", name: "shot.png", imageType: "png", byteLength: 10, previewUrl: "blob:test", data: "AA==",
  }));
  context.after(() => images.dispose());
  await images.add([new Blob([new Uint8Array(10)], { type: "image/png" })]);
  assert.equal(isSomethingOpen(isOpen), true, "attached picture stops reload");
  images.dispose();

  // Form fields, passwords (never stored), picked files, and resetting/closing them.
  const templateField = stubField({ value: "", defaultValue: "" });
  noteFieldFocus(templateField);
  templateField.value = "m5-dev";
  noteChangedField(templateField);
  assert.equal(isSomethingOpen(isOpen), true);
  templateField.value = "";
  assert.equal(isSomethingOpen(isOpen), false, "emptied field stops blocking");

  const renameField = stubField({ value: "agent-1", defaultValue: "agent-1" });
  noteFieldFocus(renameField);
  renameField.value = "agent-2";
  noteChangedField(renameField);
  assert.equal(isSomethingOpen(isOpen), true);
  renameField.value = "agent-1";
  assert.equal(isSomethingOpen(isOpen), false, "reset field stops blocking");

  const closedField = stubField({ value: "half typed", isConnected: true });
  noteChangedField(closedField);
  closedField.isConnected = false;
  assert.equal(isSomethingOpen(isOpen), false, "closed form stops blocking");

  const password = stubField({ type: "password", value: "my-passphrase-value" });
  noteChangedField(password);
  assert.equal(reloadForBuild("b2", page), false, "password field stops reload");
  composers.keep(storage);
  assert.equal(storage.allText().includes("my-passphrase-value"), false, "password text never enters storage");
  password.value = "";

  const fileInput = stubField({ type: "file", files: { length: 1 }, matching: ["[data-carried-draft]"] });
  noteChangedField(fileInput);
  assert.equal(reloadForBuild("b2", page), false, "picked file stops reload even inside carried form");
  fileInput.files = { length: 0 };

  assert.equal(reloadForBuild("b2", page), true, "with nothing open, automatic reload proceeds");
  assert.equal(reloadForBuild("b2", page), false, "same build never loops");
  assert.equal(reloads, 1);
});

void test("message box text and its terminal are kept once by both automatic reload and the banner button", () => {
  for (const mode of ["auto", "banner"] as const) {
    const storage = memory();
    const before = new ComposerDrafts(() => new DraftImageList(fakePreviews));
    const occupant = { machine: "m1", paneId: "p1", id: "terminal-1", occurrenceId: "occ-1" };
    const draft = before.draftFor(occupant);
    draft.text = "not sent yet";
    draft.route = "prompt";
    before.claim(occupant);
    let reloads = 0;
    if (mode === "auto") {
      assert.equal(reloadForBuild("b1", {
        storage,
        isOpen: () => false,
        keepDrafts: (target) => before.keep(target),
        reload: () => { reloads += 1; },
      }), true);
    } else {
      reloadWithDrafts(storage, (target) => before.keep(target), () => { reloads += 1; });
    }
    assert.equal(reloads, 1);
    const after = new ComposerDrafts(() => new DraftImageList(fakePreviews));
    after.restore(storage);
    const restored = after.draftFor(occupant);
    assert.equal(restored.text, "not sent yet", `${mode} reload keeps message box text`);
    assert.equal(after.holds(restored, "terminal-1"), true, `${mode} reload keeps terminal owner`);
    const second = new ComposerDrafts(() => new DraftImageList(fakePreviews));
    second.restore(storage);
    assert.equal(second.draftFor(occupant).text, "", `${mode} reload reads kept text once`);
  }
});

void test("AgentSurface with a half-typed answer and AskReply with a picked option stop automatic reload and keep their input intact", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const mounted = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/update-reload-harness.mts`) as typeof import("./update-reload-harness.mts");
      const host = document.createElement("div");
      document.body.replaceChildren(host);
      return harness.mountUpdateReloadSurface(host);
    }, sharedWebTestServerUrl());

    // Half-typed answer in AgentSurface stops automatic reload and stays in the box.
    const answerBox = page.locator('[data-walk="agent-answer-composer"]');
    await answerBox.waitFor();
    await answerBox.fill("use plan B");
    assert.equal(await mounted.evaluate((surface) => surface.tryReload("b-ans")), false, "half-typed AgentSurface answer stops automatic reload");
    assert.equal(await mounted.evaluate((surface) => surface.reloads()), 0);
    assert.equal(await answerBox.inputValue(), "use plan B", "half-typed answer stays in the box");
    await answerBox.fill("");

    // Real AskReply option selection marks data-unsent-work in the DOM and stops automatic reload until cleared.
    const proceed = page.getByRole("button", { name: "Proceed", exact: true });
    await proceed.click();
    assert.equal(await mounted.evaluate((surface) => surface.tryReload("b-opt")), false, "picked AskReply option stops automatic reload");
    assert.equal(await proceed.getAttribute("aria-pressed"), "true");
    await proceed.click();

    // Ordinary message box text in AgentSurface reloads automatically and survives once in storage.
    const composer = page.locator("#agent-send-prompt");
    await composer.fill("half written message");
    assert.equal(await mounted.evaluate((surface) => surface.tryReload("b-msg")), true, "message box text does not block automatic reload");
    assert.equal(await mounted.evaluate((surface) => surface.reloads()), 1);
    assert.equal(await mounted.evaluate((surface) => surface.restoreKeptText()), "half written message");
    await mounted.evaluate((surface) => surface.unmount());
  } finally {
    await browser.close();
  }
});
