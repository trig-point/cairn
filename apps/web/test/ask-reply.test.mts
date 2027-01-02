import assert from "node:assert/strict";
import test, { before } from "node:test";
import { Children, isValidElement, type FormEvent, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, PERSON_CHECK_PATH, GITHUB_PULL_REQUEST_PATH, GITHUB_WEB_ORIGIN, glossaryDefinitionSchema, type DirectorSnapshot, type OperatorAnswer, type OperatorAsk } from "@cairn/contract";
import type { Page } from "playwright";
import type { AskReply, DirectorRow } from "../src/app/pages/OperatorAsksPage.tsx";
import type { AgentRow, FleetSnapshot } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { closeDashboardPage, openDashboardPage, storyFleet, workingLanesFleet, laneOrchestrator } from "./support/fleet-dashboard-page.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { nextFrame, sentFrames, storedAsk, TEXT, TITLE, WHEN, withPage } from "./support/ask-page.mts";
import { createOperatorAskTransport } from "../src/features/transport/operator-asks.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

let renderReply: typeof AskReply;
let renderDirector: typeof DirectorRow;
let pollMilliseconds: number;
before(async () => {
  const [page, asks] = await loadWebSsrModules([
    "/src/app/pages/OperatorAsksPage.tsx",
    "/src/app/operator-asks.tsx",
  ]);
  pollMilliseconds = (asks as { ASK_POLL_MILLISECONDS: number }).ASK_POLL_MILLISECONDS;
  ({ AskReply: renderReply, DirectorRow: renderDirector } = page as { AskReply: typeof AskReply; DirectorRow: typeof DirectorRow });
});

function draft(reply = "", options = ["Proceed", "Hold"], decision?: string) {
  const submissions: Array<{ reply: string; option?: string | undefined }> = [];
  let updatedAt = "2026-11-24T20:50:00.000Z";
  let selectedOption: Parameters<typeof AskReply>[0]["selectedOption"];
  function render() {
    const form = renderReply({
      ask: { options, updatedAt, decision }, reply, setReply: () => undefined, disabled: false,
      selectedOption, setSelectedOption: value => { selectedOption = value; },
      submit: (reply, option) => { submissions.push({ reply, option }); },
    }) as ReactElement<{
      onSubmit: (event: Pick<FormEvent, "preventDefault">) => void;
      children: [
        ReactElement<{ children: ReactElement<{ onClick: () => void; "aria-pressed": boolean }>[] }>,
        ReactElement,
        ReactElement<{ disabled: boolean }>,
      ];
    }>;
    const [choices, , send] = form.props.children;
    return { form, choices: choices.props.children, send: send.props };
  }
  return {
    get answers() { return submissions.map(({ reply }) => reply); },
    submissions,
    updateAsk: () => { updatedAt = "2026-11-24T20:55:00.000Z"; },
    select: (index: number) => { render().choices[index]!.props.onClick(); },
    pressed: (index: number) => render().choices[index]!.props["aria-pressed"],
    disabled: () => render().send.disabled,
    send: () => { render().form.props.onSubmit({ preventDefault: () => undefined }); },
  };
}

void test("a design decision question sends only with one of its options chosen", () => {
  const answer = draft("Because of the log", ["Keep it", "Change it"], "65c6e1a2-3b4c-4d5e-8f90-123456789abc");
  assert.equal(answer.disabled(), true);
  answer.send();
  answer.select(1);
  answer.send();
  assert.deepEqual(answer.answers, ["Change it: Because of the log"]);
});

void test("sends a selected option on Send", () => {
  const answer = draft();
  answer.select(0);
  assert.deepEqual(answer.answers, []);
  assert.equal(answer.pressed(0), true);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed"]);
});

void test("a review option and its typed text send together, and identical free text names no option", () => {
  const reviewOptions = [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND];
  const typed = draft(APPROVE_REVIEW_ROUND, reviewOptions);
  typed.send();
  const chosen = draft("Why again?", reviewOptions);
  chosen.select(0);
  assert.deepEqual(chosen.submissions, []);
  chosen.send();
  assert.deepEqual([...typed.submissions, ...chosen.submissions], [
    { reply: APPROVE_REVIEW_ROUND, option: undefined },
    { reply: `${APPROVE_REVIEW_ROUND}: Why again?`, option: APPROVE_REVIEW_ROUND },
  ]);
});

void test("sends only the note after clearing the option", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.select(0);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.disabled(), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("sends the option and note as one answer", () => {
  const answer = draft("  After lunch  ");
  answer.select(0);
  answer.send();
  assert.deepEqual(answer.answers, ["Proceed: After lunch"]);
});

void test("sends the most recently selected option", () => {
  const answer = draft();
  answer.select(0);
  answer.select(1);
  assert.equal(answer.pressed(0), false);
  assert.equal(answer.pressed(1), true);
  answer.send();
  assert.deepEqual(answer.answers, ["Hold"]);
});

void test("disables Send when the draft has neither option nor note", () => {
  const answer = draft("  ");
  assert.equal(answer.disabled(), true);
  answer.select(0);
  assert.equal(answer.disabled(), false);
  answer.select(0);
  assert.equal(answer.disabled(), true);
  answer.send();
  assert.deepEqual(answer.answers, []);
});

void test("clears the selected option and keeps the note when an open ask changes", () => {
  const answer = draft("After lunch");
  answer.select(0);
  assert.equal(answer.pressed(0), true);

  answer.updateAsk();
  assert.equal(answer.pressed(0), false);
  answer.send();
  assert.deepEqual(answer.answers, ["After lunch"]);
});

void test("offers the one matching director launch and submits its displayed occurrence", () => {
  const candidate = { ref: { kind: "cairn" as const, node: "m5", value: "new" },
    name: "cairn-director", paneId: "wZ1:p1", occurrenceId: "new-launch" };
  const snapshot: DirectorSnapshot = { kind: "director", state: "Gone", canSet: true, directed: [],
    designation: { ref: { ...candidate.ref, value: "old" }, label: candidate.name, updatedAt: "old-revision" },
    candidates: [candidate, { ...candidate, ref: { ...candidate.ref, node: "m1" } }] };
  const sent: unknown[] = [];
  const render = (director: DirectorSnapshot, changing = false) => renderDirector({
    director, changingFrom: changing ? director.designation?.updatedAt ?? null : undefined, change: () => undefined, submit: operation => sent.push(operation), pending: false,
  });
  const row = render(snapshot);
  const markup = renderToStaticMarkup(row);
  assert.match(markup, /cairn-director.*m5.*Gone/);
  assert.match(markup, /Use cairn-director.*wZ1:p1.*new session/);
  function clickReplacement(node: ReactNode): void {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
    if (typeof node.props.children === "string" && node.props.children.startsWith("Use ")) node.props.onClick?.();
    else Children.forEach(node.props.children, clickReplacement);
  }
  clickReplacement(row);
  assert.deepEqual(sent, [{ action: "set-director", ref: candidate.ref, occurrenceId: "new-launch", expected: "old-revision" }]);
  assert.doesNotMatch(renderToStaticMarkup(render({ ...snapshot, state: "Machine unavailable" })), /new session/);
  const unavailable = renderToStaticMarkup(render({ ...snapshot, state: "Pane unavailable" }));
  assert.match(unavailable, /cairn-director.*m5.*Pane unavailable/);
  assert.doesNotMatch(unavailable, /Live|new session/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, state: "Not set", designation: null })), /wZ1:p1/);
  assert.match(renderToStaticMarkup(render({ ...snapshot, canSet: false })), /Operator sign-in \(Access\) required to set the director/);
});

void test("a new designation closes the picker for the superseded revision", () => {
  const ref = { kind: "cairn" as const, node: "m5", value: "current" };
  const director: DirectorSnapshot = { kind: "director", state: "Live", canSet: true, directed: [],
    designation: { ref, label: "Director", updatedAt: "old-revision" },
    candidates: [{ ref, name: "Candidate", paneId: "pane", occurrenceId: "launch" }] };
  const render = (snapshot: DirectorSnapshot, changingFrom: string) => renderToStaticMarkup(renderDirector({
    director: snapshot, changingFrom, change: () => undefined, submit: () => undefined, pending: false,
  }));
  assert.match(render(director, "old-revision"), /Choose director/);
  const refreshed = { ...director, designation: { ref, label: "New director", updatedAt: "new-revision" } };
  const updated = render(refreshed, "old-revision");
  assert.match(updated, /New director/);
  assert.doesNotMatch(updated, /Choose director/);
  assert.match(render(refreshed, "new-revision"), /Choose director/);
});

function crewRow(name: string, over: Partial<AgentRow> = {}): AgentRow {
  return {
    id: name, name, agentName: name, machine: "mac", parentId: null, role: "orchestrator", feed: "live",
    sessionId: `session-${name}`, agentKind: "claude", liveness: "live", assignment: "waiting", quietSeconds: null, asOf: null,
    ...over,
  } as AgentRow;
}

function crewFleet(agents: AgentRow[], feed: "live" | "dropped" | "unreachable" = "live"): FleetSnapshot {
  return { ...storyFleet(() => agents), feeds: [{ machine: "mac", feed, since: null, rosterComplete: true }] };
}

const unsetDirector: DirectorSnapshot = { kind: "director", state: "Not set", designation: null, canSet: false, candidates: [], directed: [] };

function crewMarkup(director: DirectorSnapshot, fleet?: FleetSnapshot): string {
  return renderToStaticMarkup(renderDirector({
    director, fleet, changingFrom: undefined, change: () => undefined, submit: () => undefined, pending: false,
  }));
}

/** Each listed name with whether it is ticked. */
function listed(markup: string): [string, boolean][] {
  return markup.split("<li").slice(1).map(item => [/<span[^>]*>([^<]*)</.exec(item)?.[1] ?? "", item.includes('checked=""')]);
}

void test("the crew list shows only open orchestrators, and a closed one is ticked again when it opens", () => {
  const director = { ...unsetDirector, directed: ["closed-orch"] };
  const closed = crewMarkup(director, crewFleet([crewRow("open-orch")]));
  assert.deepEqual(listed(closed), [["open-orch", false]]);
  assert.doesNotMatch(closed, /Not found/);
  assert.equal(closed.match(/disabled=""/g)?.length, 1);
  assert.deepEqual(listed(crewMarkup(director, crewFleet([crewRow("open-orch"), crewRow("closed-orch")]))),
    [["closed-orch", true], ["open-orch", false]]);
});

void test("the director is not in its own crew list, by its ref or by its role", () => {
  const ref = { kind: "session" as const, node: "mac", value: JSON.stringify(["claude", "session-chosen"]) };
  const director = { ...unsetDirector, state: "Live" as const, designation: { ref, label: "chosen", updatedAt: "revision" } };
  const fleet = crewFleet([crewRow("chosen"), crewRow("restarted", { role: "director" }), crewRow("open-orch")]);
  assert.deepEqual(listed(crewMarkup(director, fleet)), [["open-orch", false]]);
});

void test("a director chosen under its session is still matched once it has a Cairn ID", () => {
  const ref = { kind: "session" as const, node: "mac", value: JSON.stringify(["claude", "session-chosen"]) };
  const director = { ...unsetDirector, state: "Live" as const, designation: { ref, label: "old-label", updatedAt: "revision" } };
  const bound = crewRow("new-name", { sessionId: "session-chosen", cairnAgentId: "agent-1", cairnAgentIdStatus: "bound" });
  const markup = crewMarkup(director, crewFleet([bound, crewRow("open-orch")]));
  assert.match(markup, /Director · <\/strong>new-name · mac/);
  assert.deepEqual(listed(markup), [["open-orch", false]]);
});

void test("the director line shows the agent's present name, and the stored label once its row is gone", () => {
  const ref = { kind: "session" as const, node: "mac", value: JSON.stringify(["claude", "session-chosen"]) };
  const director = { ...unsetDirector, state: "Live" as const, designation: { ref, label: "old-label", updatedAt: "revision" } };
  const renamed = crewRow("new-name", { sessionId: "session-chosen" });
  assert.match(crewMarkup(director, crewFleet([renamed])), /Director · <\/strong>new-name · mac/);
  assert.match(crewMarkup(director, crewFleet([])), /Director · <\/strong>old-label · mac/);
});

void test("only a complete, empty list says no orchestrators are open", () => {
  const missing = /Names may be missing/;
  const none = /No orchestrators open/;
  const loading = [
    undefined,
    { ...crewFleet([]), feeds: [] },
    { ...crewFleet([]), feeds: [{ machine: "mac", feed: "live" as const, since: null }] },
    crewFleet([crewRow("open-orch", { rosterPending: true })]),
    crewFleet([crewRow("open-orch")], "dropped"),
    crewFleet([], "unreachable"),
    { ...crewFleet([]), feeds: [{ machine: "mac", feed: "live" as const, since: null, rosterComplete: false as const }] },
  ];
  for (const fleet of loading) {
    const markup = crewMarkup(unsetDirector, fleet);
    assert.match(markup, missing);
    assert.doesNotMatch(markup, none);
    assert.deepEqual(listed(markup), []);
  }
  const empty = crewMarkup(unsetDirector, crewFleet([]));
  assert.match(empty, none);
  assert.doesNotMatch(empty, missing);
});

/**
 * The cases below open the real Asks and Answers pages with the app's definition and ticket sources, both on a
 * stepped clock. Ticket replies are intercepted at the network and definition requests are recorded.
 */
launchBrowser();

void test("an image answer waits 120 seconds for the host to save it", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = createOperatorAskTransport(() => true);
  bridge.connect();
  const answer = { action: "answer" as const, id: storedAsk.id, answer: "See image", updatedAt: storedAsk.updatedAt };
  const text = assert.rejects(bridge.client.request(answer), /Ask request timed out/u);
  let imageSettled = false;
  const image = assert.rejects(bridge.client.request({ ...answer, attachments: [{ data: "iVBORw0KGgo=" }] })
    .finally(() => { imageSettled = true; }), /Ask request timed out/u);
  context.mock.timers.tick(10_000);
  await text;
  context.mock.timers.tick(109_999);
  await Promise.resolve();
  assert.equal(imageSettled, false);
  context.mock.timers.tick(1);
  await image;
});

void test("an ask reply keeps its images through reconnect and sends them with the chosen option", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [storedAsk] }, async page => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    const send = page.getByRole("button", { name: "Send reply" });
    await reply.waitFor();
    assert.equal(await page.getByRole("button", { name: "Attach image" }).count(), 1);
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const jpeg = Buffer.from([255, 216, 255, 224]);
    await page.locator("[data-prompt-attachment-input]").setInputFiles({ name: "first.png", mimeType: "image/png", buffer: png });
    await reply.evaluate((box, bytes) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([Uint8Array.from(bytes)], "second.jpg", { type: "image/jpeg" }));
      box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, [...jpeg]);
    await page.getByRole("button", { name: "Remove second.jpg" }).waitFor();
    assert.equal(await send.isDisabled(), true);
    await page.evaluate(() => window.storyAsks!.disconnect());
    await page.getByText("Operator asks unavailable").waitFor();
    await page.evaluate(() => window.storyAsks!.connect());
    await page.getByRole("button", { name: "Remove second.jpg" }).waitFor();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await send.click();
    const frame = await nextFrame(page, "operator.ask.request");
    assert.deepEqual(frame.operation, { action: "answer", id: storedAsk.id, answer: "Retry", option: "Retry",
      updatedAt: storedAsk.updatedAt, attachments: [png, jpeg].map(bytes => ({ data: bytes.toString("base64") })) });
  }));

void test("a full image store leaves the reply and image in the box", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [storedAsk] }, async page => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("See screenshot");
    await page.locator("[data-prompt-attachment-input]").setInputFiles({
      name: "screen.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgo=", "base64"),
    });
    const remove = page.getByRole("button", { name: "Remove screen.png" });
    await remove.waitFor();
    await page.evaluate(() => window.storyAsks!.refuseAnswers("Answer image store is full"));
    const send = page.getByRole("button", { name: "Send reply" });
    await send.click();
    await page.getByRole("alert").filter({ hasText: "Answer image store is full" }).waitFor();
    assert.equal(await reply.inputValue(), "See screenshot");
    assert.equal(await remove.count(), 1);
    assert.equal(await send.isEnabled(), true);
  }));

const cameraAnswerPage = {
  route: "/operator-asks/ask_HOVER", askDetails: [storedAsk], context: { hasTouch: true },
};
const askPhoto = { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgo=", "base64") };

async function openAskCamera(page: Page) {
  await page.getByRole("button", { name: "Attach image" }).tap();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Take photo" }).tap();
  return chooser;
}

void test("a photo from the open camera joins the ask draft after reconnect", () =>
  withPage(cameraAnswerPage, async page => {
    const camera = await openAskCamera(page);
    await page.evaluate(() => window.storyAsks!.disconnect());
    const unavailable = page.getByText("Operator asks unavailable");
    await unavailable.waitFor();
    await page.evaluate(() => {
      window.storyAsks!.reads("hold");
      window.storyAsks!.connect();
    });
    await page.getByText("Loading ask", { exact: true }).waitFor();
    await camera.setFiles(askPhoto);
    const added = page.getByRole("button", { name: "Remove photo.png" });
    await added.or(page.getByText("Photo not added", { exact: true })).waitFor();
    assert.equal(await added.count(), 1);
    await page.evaluate(() => window.storyAsks!.reads("answer"));
    await page.getByText("Loading ask", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await added.count(), 1);
  }));

void test("a photo from the open camera joins the ask draft while disconnected", () =>
  withPage(cameraAnswerPage, async page => {
    const camera = await openAskCamera(page);
    await page.getByRole("textbox", { name: "Reply" }).fill("See photo");
    await page.evaluate(() => window.storyAsks!.disconnect());
    await page.getByText("Operator asks unavailable").waitFor();
    await camera.setFiles(askPhoto);
    const added = page.getByRole("button", { name: "Remove photo.png" });
    await added.or(page.getByText("Photo not added", { exact: true })).waitFor();
    assert.equal(await added.count(), 1);
    assert.equal(await page.getByRole("button", { name: "Send reply" }).isDisabled(), true);
  }));

void test("a photo returned after the ask was answered says Photo not added", () =>
  withPage(cameraAnswerPage, async page => {
    const camera = await openAskCamera(page);
    await page.getByRole("textbox", { name: "Reply" }).fill("Answered");
    await page.locator("[data-prompt-attachment-input]").setInputFiles(askPhoto);
    await page.getByRole("button", { name: "Remove photo.png" }).waitFor();
    await page.evaluate(ask => window.storyAsks!.replace(ask), { ...storedAsk, status: "answered" as const, answer: "Answered" });
    await page.getByRole("button", { name: "Send reply" }).click();
    await page.getByRole("status").filter({ hasText: "Not delivered" }).waitFor();
    assert.equal(await page.getByText("Photo not added", { exact: true }).count(), 0);
    await camera.setFiles(askPhoto);
    const refused = page.getByText("Photo not added", { exact: true });
    await refused.or(page.getByRole("button", { name: "Remove photo.png" })).waitFor();
    assert.equal(await refused.count(), 1);
  }));

void test("file drops keep the ask draft and only an enabled form adds the image", () =>
  withPage(cameraAnswerPage, async page => {
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("Keep this");
    const drop = (target: typeof reply, name: string) => target.evaluate((element, selected) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], selected));
      return ["dragover", "drop"].map(type => element.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })));
    }, name);
    assert.deepEqual(await drop(reply, "kept.png"), [false, false]);
    const kept = page.getByRole("button", { name: "Remove kept.png" });
    await kept.waitFor();
    assert.deepEqual(await drop(page.getByRole("heading", { name: storedAsk.title }), "outside.png"), [false, false]);
    await page.evaluate(() => window.storyAsks!.disconnect());
    await page.getByText("Operator asks unavailable").waitFor();
    assert.deepEqual(await drop(reply, "offline.png"), [false, false]);
    await page.getByText("Photo not added", { exact: true }).waitFor();
    assert.equal(await reply.inputValue(), "Keep this");
    assert.equal(await kept.count(), 1);
    assert.equal(await page.getByRole("button", { name: /Remove (outside|offline)/u }).count(), 0);
  }));

void test("a photo kept offline is refused aloud once when the ask was withdrawn", () =>
  withPage(cameraAnswerPage, async page => {
    const camera = await openAskCamera(page);
    await page.evaluate(() => window.storyAsks!.disconnect());
    await page.getByText("Operator asks unavailable").waitFor();
    await camera.setFiles(askPhoto);
    await page.getByRole("button", { name: "Remove photo.png" }).waitFor();
    await page.evaluate(ask => {
      window.storyAsks!.replace(ask);
      window.storyAsks!.connect();
    }, { ...storedAsk, status: "withdrawn" as const });
    await page.getByText("withdrawn", { exact: true }).waitFor();
    const notice = page.getByText("Photo not added", { exact: true });
    assert.equal(await notice.count(), 1);
  }));

void test("an answered ask shows the saved images in their recorded order", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, status: "answered", answer: "Two pictures",
    answerImages: ["second", "first"].map(id => ({ id, type: "png", sizeBytes: 8, state: "gone" })),
  }] }, async page => {
    await page.getByText("Two pictures", { exact: false }).waitFor();
    const ids = await page.locator("[data-chat-sent-image]").evaluateAll(items => items.map(item => item.getAttribute("data-chat-sent-image")));
    assert.deepEqual(ids, ["second", "first"]);
  }));

void test("after a lost reply only someone else's answer discards the draft photo with a notice", async () => {
  for (const answer of ["My answer", "Another answer"]) await withPage(cameraAnswerPage, async page => {
    await page.getByRole("textbox", { name: "Reply" }).fill("My answer");
    await page.locator("[data-prompt-attachment-input]").setInputFiles(askPhoto);
    await page.getByRole("button", { name: "Remove photo.png" }).waitFor();
    await page.evaluate(() => window.storyAsks!.reads("hold"));
    await page.getByRole("button", { name: "Send reply" }).click();
    await nextFrame(page, "operator.ask.request");
    await page.evaluate(ask => {
      window.storyAsks!.disconnect();
      window.storyAsks!.replace(ask);
      window.storyAsks!.reads("answer");
      window.storyAsks!.connect();
    }, { ...storedAsk, status: "answered", answer, answerImages: [{ id: "saved", type: "png", sizeBytes: 8, state: "gone" }] } satisfies OperatorAsk);
    await page.getByRole("status").filter({ hasText: "Not delivered" }).waitFor();
    assert.equal(await page.getByText("Photo not added", { exact: true }).count(), answer === "My answer" ? 0 : 1);
  });
});

const DEFINITION = "The file is still open.";
const answeredAsk: OperatorAsk = { ...storedAsk, status: "answered", answer: "Retry", delivery: "sending" };
const storedAnswer: OperatorAnswer = {
  id: "answer_HOVER", machine: "mac", crew: "web", title: "Why the rename failed", question: "Why?", body: TEXT,
  createdAt: WHEN, readAt: null,
};

const advance = (page: Page, milliseconds: number) => page.evaluate((step) => window.storyHovers!.advance(step), milliseconds);
const lookups = (page: Page) => page.evaluate(() => [window.storyHovers!.definitions.map(({ term }) => term), [...window.storyHovers!.tickets]]);
const ticketLink = (page: Page) => page.locator('a[data-ticket-link="CAI-6476"]');
const ticketBox = (page: Page) => page.locator("[data-ticket-popover][data-state=open]");

async function assertNoLookupOnShow(page: Page): Promise<void> {
  await ticketLink(page).waitFor();
  await advance(page, 60_000);
  assert.deepEqual(await lookups(page), [[], []]);
}

async function assertHovers(page: Page): Promise<void> {
  await page.locator('[data-glossary-term="EBUSY"]').hover();
  await advance(page, 1_000);
  const requestId = await page.evaluate(() => window.storyHovers!.definitions[0]?.requestId);
  assert.ok(requestId !== undefined, "no definition request was sent");
  await page.evaluate((frame) => window.storyHovers!.reply(frame), {
    type: glossaryDefinitionSchema.shape.type.value, requestId, definition: DEFINITION, learnMoreUrl: "https://localhost/term", learnMoreLabel: "Learn more",
  });
  await page.locator("[data-glossary-popover][data-state=open] [data-glossary-definition]", { hasText: DEFINITION }).waitFor();
  await page.mouse.move(1_270, 790);
  await advance(page, 1_000);
  await page.locator("[data-glossary-popover]").waitFor({ state: "detached" });
  await ticketLink(page).hover();
  await advance(page, 250);
  await ticketBox(page).filter({ hasText: TITLE }).filter({ hasText: "In Review" }).waitFor();
  assert.deepEqual(await lookups(page), [["EBUSY"], ["CAI-6476"]]);
}

async function leaveTicket(page: Page): Promise<void> {
  await page.mouse.move(1_270, 790);
  await advance(page, 150);
  await page.locator("[data-ticket-popover]").waitFor({ state: "detached" });
}

void test("an open ask looks nothing up until a hover, which leaves the reply field and options alone", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [storedAsk] }, async (page) => {
    await assertNoLookupOnShow(page);
    const reply = page.getByRole("textbox", { name: "Reply" });
    await reply.fill("Half a reply");
    await assertHovers(page);
    await leaveTicket(page);
    assert.deepEqual(await reply.evaluate((field: HTMLTextAreaElement) => [field === document.activeElement, field.value]), [true, "Half a reply"]);
    assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).getAttribute("aria-pressed"), "false");
  }));

void test("a click on a review option only selects it, and Send reply sends it with the typed text", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, options: [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND],
    reviewRound: { repository: "example/repo", pr: 17, round: 4, checkpoint: 1234 }, reviewAnswers: ["No", "Different causes", "Yes"] }] }, async (page) => {
    await page.getByRole("textbox", { name: "Reply" }).fill("Why again?");
    const approve = page.getByRole("button", { name: APPROVE_REVIEW_ROUND, exact: true });
    await approve.click();
    assert.equal(await approve.getAttribute("aria-pressed"), "true");
    assert.deepEqual(await sentFrames(page, "operator.ask.request"), []);
    await page.getByRole("button", { name: "Send reply" }).click();
    await nextFrame(page, "operator.ask.request");
    const sent = await sentFrames(page, "operator.ask.request");
    assert.equal(sent.length, 1);
    assert.partialDeepStrictEqual(sent[0], { operation: { action: "answer", answer: `${APPROVE_REVIEW_ROUND}: Why again?`, option: APPROVE_REVIEW_ROUND } });
  }));

void test("an answered ask opened from the list has both hovers", () =>
  withPage({ route: "/operator-asks", asks: 1, askDetails: [{ ...answeredAsk, delivery: "delivered" }], listedAsks: [answeredAsk] }, async (page) => {
    await page.getByText(answeredAsk.title).click();
    await assertNoLookupOnShow(page);
    await assertHovers(page);
  }));

void test("an answer looks nothing up until a hover and has both hovers", () =>
  withPage({ route: "/operator-answers/answer_HOVER", answers: [storedAnswer] }, async (page) => {
    await assertNoLookupOnShow(page);
    await assertHovers(page);
  }));

void test("an open hover stays through the delivery poll and sends no second lookup", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [answeredAsk] }, async (page) => {
    await ticketLink(page).hover();
    await advance(page, 250);
    await ticketBox(page).filter({ hasText: TITLE }).waitFor();
    await page.evaluate((ask) => window.storyAsks!.replace(ask), { ...answeredAsk, delivery: "not-delivered" as const, deliveryReason: "No posting agent" });
    await page.getByText("No posting agent").waitFor();
    assert.equal(await ticketBox(page).filter({ hasText: TITLE }).count(), 1);
    assert.deepEqual(await lookups(page), [[], ["CAI-6476"]]);
  }));

void test("a start-up ask offers the agent's terminal in place of the reply form", () => {
  const startup = { nodeId: "mac", agentId: "term_1", occurrenceId: "occurrence-1" };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, options: [], startup }] }, async (page) => {
    const link = page.getByRole("link", { name: "Open terminal" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "/agents/on/mac/term_1?occurrence=occurrence-1&view=ask-terminal");
    assert.equal(await page.getByRole("textbox", { name: "Reply" }).count(), 0);
  });
});

void test("an open start-up ask is read again, an ordinary open ask is not", async () => {
  const startup = { nodeId: "mac", agentId: "term_1", occurrenceId: "occurrence-1" };
  const cases: ReadonlyArray<readonly [OperatorAsk, boolean]> = [[{ ...storedAsk, options: [], startup }, true], [storedAsk, false]];
  for (const [ask, readAgain] of cases) {
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
      route: "/operator-asks/ask_HOVER", asks: 0, askDetails: [ask], prepare: context => context.clock.install(),
    });
    try {
      await page.getByRole("heading", { name: ask.title }).waitFor();
      await page.evaluate(() => window.storyAsks!.reads("hold"));
      await page.clock.runFor(pollMilliseconds);
      assert.equal(await page.evaluate(() => window.storyAsks!.unanswered() > 0), readAgain, String(readAgain));
      if (readAgain) {
        await page.evaluate((next) => window.storyAsks!.replace(next), { ...ask, body: "Trust this folder?", updatedAt: "2026-12-22T12:05:00.000Z" });
        await page.evaluate(() => window.storyAsks!.reads("answer"));
        await page.clock.runFor(1);
        await page.getByText("Trust this folder?").waitFor();
        assert.equal(await page.getByRole("button", { name: "Review updated ask" }).count(), 0);
      }
    } finally {
      await closeDashboardPage(page);
    }
  }
});

const STARTUP = { nodeId: "mac", agentId: "term_1", occurrenceId: "occurrence-1" };
const stoppable = (occurrenceId: string, sessionId: string | null = null) => storyFleet((rows) => [...rows,
  { ...rows[0]!, id: STARTUP.agentId, name: "stuck-lane", machine: STARTUP.nodeId, occurrenceId, sessionId, paneId: "pane-stuck" }]);
const withStartupAsk = (body: (page: Page) => Promise<void>, sessionId: string | null = null) => withPage(
  { route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, options: [], startup: STARTUP }], snapshot: stoppable(STARTUP.occurrenceId, sessionId), wire: true }, body);
const stopButton = (page: Page) => page.getByRole("button", { name: "Stop the lane" });
const stopSent = (page: Page) => page.evaluate(() => [window.storyWire!.claims.length, window.storyWire!.kills]);

// The host takes a kill only under the agent's session when it has one, else under its occurrence.
for (const [row, sessionId, killedUnder] of [
  ["without a session", null, "occurrence/occurrence-1"],
  ["with a session", "session-1", "session-1"],
] as const) {
  void test(`Stop on a start-up ask for a row ${row} sends one kill, only after the confirmation`, () =>
    withStartupAsk(async (page) => {
      const dialog = page.getByRole("alertdialog", { name: "Stop confirmation" });
      await stopButton(page).click();
      await dialog.waitFor();
      assert.deepEqual(await stopSent(page), [0, []]);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(await stopSent(page), [0, []]);
      await stopButton(page).click();
      await dialog.getByRole("button", { name: "Stop", exact: true }).click();
      await page.getByRole("button", { name: "Stopping..." }).and(page.locator(":disabled")).waitFor();
      assert.deepEqual(await stopSent(page), [0, [{ sessionId: killedUnder, occurrenceId: STARTUP.occurrenceId }]]);
    }, sessionId));
}

void test("a start-up ask whose occurrence is not in the fleet offers the terminal and no Stop", () =>
  withStartupAsk(async (page) => {
    await stopButton(page).waitFor();
    await page.evaluate((next) => window.storyFleet!.push(next), stoppable("occurrence-2"));
    await stopButton(page).waitFor({ state: "detached" });
    assert.equal(await page.getByRole("link", { name: "Open terminal" }).count(), 1);
  }));

const REFERENCES = "See #157, octo/other#9 and commit a1b2c3d4.";
const NAMED = `${GITHUB_WEB_ORIGIN}/octo/other/pull/9`;
const LINKED = [`${GITHUB_WEB_ORIGIN}/Owner/Name/pull/157`, NAMED, `${GITHUB_WEB_ORIGIN}/Owner/Name/commit/a1b2c3d4`];

async function textLinks(page: Page): Promise<(string | null)[]> {
  const text = page.locator("[data-chat-markdown]", { hasText: "See #157" });
  await text.waitFor();
  return text.locator("a").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
}

void test("an ask's bare number and commit hash link to the repository it was posted from, open or answered", async () => {
  for (const stored of [storedAsk, { ...answeredAsk, delivery: "delivered" as const }]) {
    const ask: OperatorAsk = { ...stored, body: REFERENCES, githubRepo: "Owner/Name" };
    await withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
      assert.deepEqual(await textLinks(page), LINKED, ask.status);
    });
  }
});

void test("an answer's bare number and commit hash link to the repository it was posted from", () =>
  withPage({ route: "/operator-answers/answer_HOVER", answers: [{ ...storedAnswer, body: REFERENCES, githubRepo: "Owner/Name" }] }, async (page) => {
    assert.deepEqual(await textLinks(page), LINKED);
  }));

void test("an ask and an answer without a repository keep bare numbers and hashes plain", async () => {
  await withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, body: REFERENCES }] }, async (page) => {
    assert.deepEqual(await textLinks(page), [NAMED]);
  });
  await withPage({ route: "/operator-answers/answer_HOVER", answers: [{ ...storedAnswer, body: REFERENCES }] }, async (page) => {
    assert.deepEqual(await textLinks(page), [NAMED]);
  });
});

void test("an agent's name in an ask links to its page and shows the same box", () => {
  const ask: OperatorAsk = { ...storedAsk, body: "cairn-web-cai-2565 is waiting on you." };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
    const named = page.locator('a[data-agent-link="cairn-web-cai-2565"]');
    await named.hover();
    await advance(page, 250);
    const shown = page.locator("[data-agent-popover][data-state=open]");
    await shown.filter({ hasText: "jetliner" }).filter({ hasText: "question" }).waitFor();
    await named.click();
    await page.waitForFunction(() => window.dashboardHistory!.location.pathname !== "/operator-asks/ask_HOVER");
    assert.equal(await page.evaluate(() => window.dashboardHistory!.location.pathname), "/agents/session-cairn-web-cai-2565");
  });
});

void test("an orchestrator under a director says that its lanes work, as its Fleet row does", () => {
  const working = workingLanesFleet("lanes-working");
  const director = { ...working.agents.find((row) => row.name === laneOrchestrator)!, id: "release-director", name: "release-director", agentName: "release-director",
    role: "director" as const, sessionId: "session-release-director", occurrenceId: "release-director" };
  const under = { parentId: "name:release-director", parentRef: { kind: "name" as const, node: director.machine, name: director.name } };
  const snapshot = { ...working, agents: [director, ...working.agents.map((row) => (row.name === laneOrchestrator ? { ...row, ...under } : row))] };
  const ask: OperatorAsk = { ...storedAsk, body: `${laneOrchestrator} is waiting on you.` };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask], snapshot }, async (page) => {
    await page.locator(`a[data-agent-link="${laneOrchestrator}"]`).hover();
    await advance(page, 250);
    const doing = page.locator("[data-agent-popover][data-state=open] dd").last();
    assert.equal(await doing.textContent(), "idle · 2 lanes working");
  });
});

void test("a pull request link in an ask shows the same hover", () => {
  const ask: OperatorAsk = { ...storedAsk, body: "See #157.", githubRepo: "Owner/Name" };
  return withPage({ route: "/operator-asks/ask_HOVER", askDetails: [ask] }, async (page) => {
    await page.context().route(`**${GITHUB_PULL_REQUEST_PATH}`, (route) => route.fulfill({
      json: {
        outcome: "read", readAt: WHEN,
        pullRequest: { title: TITLE, state: "open", checks: { state: "passed", counts: { passed: 3, failed: 0, skipped: 0, running: 0 } }, reviewDecision: "approved" },
      },
    }));
    const link = page.locator(`a[href="${GITHUB_WEB_ORIGIN}/Owner/Name/pull/157"]`);
    await link.waitFor();
    assert.equal(await link.getAttribute("data-pull-request-link"), "Owner/Name#157");
    await link.hover();
    await advance(page, 250);
    const box = page.locator("[data-pull-request-popover][data-state=open]");
    await box.filter({ hasText: TITLE }).filter({ hasText: "Approved" }).filter({ hasText: "3 passed" }).waitFor();
  });
});

void test("an answer held back for text in the input line shows the rows and the agent beside Retry delivery, on a phone", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, status: "answered", answer: "Wait for CI", delivery: "not-delivered",
    deliveryReason: "Input line has text", deliveryAgent: "claude-poster", deliveryPane: "w1:p1", deliveryInputLine: { rows: ["half a draft"] } }] }, async page => {
    const notice = page.locator("[data-input-line]");
    await notice.getByText("Input line has text · claude-poster", { exact: true }).waitFor();
    assert.equal(await notice.locator("pre").textContent(), "half a draft");
    await page.getByRole("button", { name: "Retry delivery" }).waitFor();
    // No agent in this fleet offers Clear line, so there is no button that cannot work.
    assert.equal(await page.getByRole("button", { name: "Clear line" }).count(), 0);
    await page.getByText("Wait for CI").waitFor();
  }, { width: 390, height: 844 }));

for (const [holds, offered] of [["the same conversation", true], ["another conversation", false]] as const) {
  void test(`an old ask's rows offer Clear line while the pane holds ${holds}`, () => {
    const snapshot = storyFleet((rows) => rows.map((row, index) => index === 0
      ? { ...row, machine: "mac", paneId: "w1:p1", sessionId: offered ? "session-poster" : "session-after-clear", occurrenceId: "occurrence-poster" } : row));
    return withPage({ route: "/operator-asks/ask_HOVER", snapshot, clearLineFinds: ["typed since"], askDetails: [{ ...storedAsk, status: "answered",
      answer: "Wait for CI", delivery: "not-delivered", deliveryReason: "Input line has text", deliveryPane: "w1:p1",
      deliveryInputLine: { rows: ["[Pasted text #1 +3 lines]"], sessionId: "session-poster", occurrenceId: "occurrence-poster" } }] }, async page => {
      const notice = page.locator("[data-input-line]");
      await notice.locator("pre").waitFor();
      await page.getByRole("button", { name: "Retry delivery" }).waitFor();
      if (!offered) {
        assert.equal(await page.getByRole("button", { name: "Clear line" }).count(), 0);
        return;
      }
      await page.getByRole("button", { name: "Clear line" }).click();
      await notice.getByText("typed since", { exact: true }).waitFor();
      assert.equal(await page.locator("body").getAttribute("data-cleared"), "[Pasted text #1 +3 lines]");
    });
  });
}

void test("the director panel shows who added a crew and takes it off, and offers the known repositories", () => {
  const sent: unknown[] = [];
  const row = renderDirector({ director: { kind: "director", state: "Not set", designation: null, canSet: true, candidates: [], directed: ["new-orch"],
    crewAdds: [{ crew: "new-orch", by: "maple", at: "2026-12-27T18:06:00.000Z" }], crewRepositories: [], knownRepositories: ["trig-point/cairn"] },
  changingFrom: undefined, change: () => undefined, submit: operation => sent.push(operation), pending: false });
  const markup = renderToStaticMarkup(row);
  assert.match(markup, /new-orch · added by maple · .*1:06.*ET/);
  assert.match(markup, /aria-label="Take off new-orch"/);
  assert.match(markup, /trig-point\/cairn/);
  assert.match(markup, />Add all</);
});

void test("leaving a design decision while confirmation loads aborts its question", () =>
  withPage({ route: "/operator-asks/ask_HOVER", askDetails: [{ ...storedAsk, decision: "decision-1", options: ["Keep it", "Change it"] }] }, async page => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const question = (request: import("playwright").Request) => new URL(request.url()).pathname === PERSON_CHECK_PATH;
    await page.route(url => url.pathname === PERSON_CHECK_PATH, async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: { outcome: "no-web-key" } });
    });
    const outcome = Promise.race([
      page.waitForEvent("requestfailed", question).then(() => "aborted"),
      page.waitForEvent("requestfinished", question).then(() => "finished"),
    ]);
    await page.getByRole("button", { name: "Change it" }).click();
    await page.locator("form").filter({ has: page.getByRole("button", { name: "Change it" }) }).getByRole("button", { name: "Send reply" }).click();
    await started.promise;
    try { await page.evaluate(() => window.dashboardHistory!.push("/operator-asks")); }
    finally { release.resolve(); }
    assert.equal(await outcome, "aborted");
    assert.equal(await page.getByRole("dialog", { name: "Confirm changing this design decision." }).count(), 0);
  }));

void test("ask links stay in place during a short browser drop", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const page = await openDashboardPage(browser, { width: 1280, height: 900 }, { route: "/", wire: "fleet", asks: 1, answers: [storedAnswer] });
  await page.clock.install();
  try {
    const waiting = page.locator('[data-operator-asks="waiting"]');
    await waiting.waitFor();
    const ask = waiting.getByRole("link", { name: "1 ask waiting" });
    const answer = waiting.getByRole("link", { name: "1 new answer" });
    await answer.waitFor();
    const links = [await ask.elementHandle(), await answer.elementHandle()];
    assert.ok(links[0] !== null && links[1] !== null);
    const before = await Promise.all(links.map((link) => link!.evaluate((element) => [element.getAttribute("href"), getComputedStyle(element).opacity])));
    assert.deepEqual(before.map((item) => item[0]), ["/operator-asks", "/operator-answers"]);
    await ask.focus();
    await page.evaluate(async () => { window.storyAsks!.disconnect(); await window.storyFleet!.disconnect(); });
    assert.equal(await waiting.count(), 1);
    assert.deepEqual(await Promise.all(links.map((link) => link!.evaluate((element) => [element.getAttribute("href"), getComputedStyle(element).opacity]))), before);
    assert.deepEqual(await Promise.all(links.map((link) => link!.evaluate((element) => element.isConnected))), [true, true]);
    assert.equal(await ask.evaluate((element) => document.activeElement === element), true);
    await page.clock.runFor(1_000);
    await page.evaluate(async () => { window.storyAsks!.set(0); window.storyAsks!.clearAnswers(); await window.storyFleet!.reconnect(); window.storyAsks!.connect(); });
    await waiting.waitFor({ state: "hidden" });
    await page.evaluate(async () => { window.storyAsks!.disconnect(); await window.storyFleet!.disconnect(); });
    assert.equal(await waiting.count(), 0);
    assert.equal(await page.locator('[data-operator-asks="unknown"]').count(), 0);
    await page.clock.runFor(5_000);
    assert.equal(await page.locator('[data-operator-asks="unknown"]').count(), 1);
    await page.evaluate(async () => {
      window.storyAsks!.set(1); await window.storyFleet!.reconnect(); window.storyAsks!.connect();
    });
    await waiting.waitFor();
    await page.evaluate(() => window.storyAsks!.holdLists(true));
    await page.clock.runFor(pollMilliseconds);
    await page.waitForFunction(() => window.storyAsks!.sent.some((frame) => frame.type === "operator.ask.request"));
    await page.evaluate(() => window.storyAsks!.disconnect());
    await page.locator('[data-operator-asks="unknown"]').waitFor();
    await page.evaluate(() => window.storyFleet!.disconnect());
    assert.equal(await waiting.count(), 1);
    await page.evaluate(async () => {
      window.storyAsks!.holdLists(false); await window.storyFleet!.reconnect(); window.storyAsks!.connect();
    });
    await waiting.waitFor();
    await page.evaluate(() => window.storyAsks!.set("unreadable"));
    await page.clock.runFor(pollMilliseconds);
    await page.locator('[data-operator-asks="unknown"]').waitFor();
    await page.evaluate(async () => { window.storyAsks!.disconnect(); await window.storyFleet!.disconnect(); });
    assert.equal(await waiting.count(), 0);
    assert.equal(await page.locator('[data-operator-asks="unknown"]').count(), 1);
  } finally { await closeDashboardPage(page); }
});
