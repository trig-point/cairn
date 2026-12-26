import assert from "node:assert/strict";
import test from "node:test";
import { clientMessageSchema, parseServerMessage, type ClientMessage, type MachineUpdateRun } from "@cairn/contract";
import type { Page } from "playwright";
import { updateLine, updateReason } from "../src/app/components/machineUpdateText.ts";
import { createMachineUpdateTransport } from "../src/features/transport/machine-updates.ts";
import { isUpdateShown, updateOffer, type UpdatableMachine } from "../src/shared/fleet/machine-updates.ts";
import { closeDashboardPage, openDashboardPage, storyFleet } from "./support/fleet-dashboard-page.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { nextFrame, sentFrames } from "./support/ask-page.mts";
import type { HarnessReport } from "@cairn/contract/fleet";
import type { AgentRow, FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";

launchBrowser();

const NODE = "mac";
const [FIRST, SECOND, THIRD, TERMINAL] = ["1", "2", "4", "3"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string, string];
const [WANTED, OLD] = ["a".repeat(40), "b".repeat(40)] as [string, string];
const ran = (state: MachineUpdateRun["state"], rest: Partial<MachineUpdateRun> = {}): MachineUpdateRun =>
  ({ id: FIRST, nodeId: NODE, state, terminalId: TERMINAL, wantedBuild: WANTED, ...rest });
const COMMAND = "sh -c 'update this machine'";
const behind: UpdatableMachine = { machine: NODE, feed: "live", actionCapabilities: ["terminal.run"], updateCommand: COMMAND };

function connected() {
  const sent: ClientMessage[] = [];
  const transport = createMachineUpdateTransport((text) => {
    const frame = JSON.parse(text) as ClientMessage;
    clientMessageSchema.parse(frame);
    sent.push(frame);
    return true;
  });
  transport.connect();
  assert.equal(sent.length, 0, "nothing is asked for until a page shows updates");
  transport.client.subscribe(() => undefined);
  const receive = (message: Record<string, unknown>) => transport.receive(parseServerMessage(message));
  const lastId = () => (sent.at(-1) as Readonly<{ requestId: string }>).requestId;
  const list = (...runs: MachineUpdateRun[]) => receive({ type: "machine.update.list", requestId: lastId(), runs });
  return { sent, transport, client: transport.client, receive, list, lastId };
}
const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

void test("a click reads the list first, then names the ended run it saw, and answers the started run", async () => {
  const { sent, client, receive, list, lastId } = connected();
  list(ran("ended"));
  const click = client.run(NODE, FIRST);
  assert.deepEqual(sent.map(({ type }) => type), ["machine.update.subscribe", "machine.update.subscribe"]);
  list(ran("ended"));
  await turn();
  const run = sent[2];
  assert.equal(run?.type, "machine.update.run");
  assert.deepEqual([run.nodeId, run.endedRunId, run.runId === FIRST], [NODE, FIRST, false]);
  const started = ran("opening", { id: run.runId });
  receive({ type: "machine.update.result", requestId: lastId(), result: { kind: "run", run: started } });
  assert.deepEqual(await click, started);
  assert.deepEqual(client.view(), { connected: true, runs: [started] });
});

void test("a click on a connection that takes the frame and answers nothing sends no run, and a refusal answers its words", async () => {
  const dead = connected();
  dead.list();
  const held = dead.client.run(NODE, undefined);
  await turn();
  dead.transport.disconnect();
  assert.equal(await held, "Not confirmed");
  assert.equal(dead.sent.some(({ type }) => type === "machine.update.run"), false);
  for (const [code, message, shown] of [["machine-not-connected", "Machine cannot open a terminal", "Machine cannot open a terminal"],
    ["unauthorized", "Operator sign-in required", "Sign in again"]]) {
    const { client, list, receive, lastId } = connected();
    const click = client.run(NODE, undefined);
    list();
    await turn();
    receive({ type: "error", requestId: lastId(), code, message });
    assert.equal(await click, shown);
  }
});

void test("a lost connection and an ended sign-in keep the going run in view, and a late reply never sets it back", async () => {
  const { transport, client, receive, list, lastId } = connected();
  const click = client.run(NODE, undefined);
  const listRequest = lastId();
  list();
  await turn();
  const runRequest = lastId();
  // The list is pushed again with the run already further than the reply says.
  receive({ type: "machine.update.list", requestId: listRequest, runs: [ran("running")] });
  receive({ type: "machine.update.result", requestId: runRequest, result: { kind: "run", run: ran("opening") } });
  assert.equal(typeof await click, "object");
  assert.deepEqual(client.view(), { connected: true, runs: [ran("running")] });
  receive({ type: "error", requestId: listRequest, code: "unauthorized", message: "Operator sign-in required" });
  assert.deepEqual(client.view(), { connected: true, runs: [ran("running")], problem: "Sign in again" });
  transport.disconnect();
  assert.equal(client.view()?.connected, false);
  assert.deepEqual(client.view()?.runs, [ran("running")]);
});

void test("each state of an update has its own short line, and an unusable folder says what to do", () => {
  const lines: [string, MachineUpdateRun, string, string?][] = [
    ["opening", ran("opening"), "Opening a terminal"],
    ["sending", ran("sending"), "Sending"],
    ["running, also after Ctrl-C", ran("running"), "Answer any question in the terminal"],
    ["exit code 0 before the report", ran("exited", { exitCode: 0 }), "Waiting for the machine's report"],
    ["the wanted build reported", ran("exited", { exitCode: 0, reportedBuild: WANTED }), "Updated"],
    ["the old build reported", ran("exited", { exitCode: 0, reportedBuild: OLD }), "Still on build bbbbbbb"],
    ["the installer failed", ran("exited", { exitCode: 7 }), "Update failed (code 7)"],
    ["the terminal was closed", ran("ended", { note: "Terminal closed" }), "Ended with no exit code", "Terminal closed"],
    ["no folder for terminals", ran("not-started", { note: "Folder is invalid" }), "Not run", "Copy the command and run it on that machine"],
  ];
  for (const [name, run, line, reason] of lines) assert.deepEqual([updateLine(run), updateReason(run, true)], [line, reason], name);
  assert.equal(updateReason(ran("not-started", { note: "Folder is invalid" }), false), undefined, "no command to copy");
  assert.equal(updateLine(ran("running"), true), "Waiting for the machine to come back");
  assert.equal(updateLine(ran("exited", { exitCode: 7 }), true), "Update failed (code 7)", "an ended update keeps its result");
  assert.equal(updateReason(ran("exited", { exitCode: 7, reportedBuild: WANTED }), true), "Machine is on the new build", "installed by hand");
});

void test("the host's command alone decides an offer, and a going update takes it away", () => {
  const offers: [string, UpdatableMachine | undefined, MachineUpdateRun | undefined, "run" | "copy" | undefined][] = [
    ["behind and connected", behind, undefined, "run"],
    ["no command: newer, unknown order, Linux", { ...behind, updateCommand: undefined }, undefined, undefined],
    ["offline", { ...behind, feed: "unreachable" }, undefined, "copy"],
    ["refused", { ...behind, feed: "unreachable", unavailable: "version-mismatch" }, undefined, "copy"],
    ["cannot run a command in a terminal", { ...behind, actionCapabilities: ["terminal.open"] }, undefined, "copy"],
    ["going", behind, ran("running"), undefined],
    ["waiting for the report", behind, ran("exited", { exitCode: 0 }), undefined],
    ["refused after exit code 0", { ...behind, feed: "unreachable", unavailable: "version-mismatch" }, ran("exited", { exitCode: 0 }), "copy"],
    ["failed", behind, ran("exited", { exitCode: 7 }), "run"],
  ];
  for (const [name, machine, run, offer] of offers) assert.equal(updateOffer(machine, run), offer, name);
});

void test("a dismissed row stays away, a going one always shows, and an old finished one never appears", () => {
  const [failed, updated] = [ran("ended"), ran("exited", { exitCode: 0, reportedBuild: WANTED })];
  const waiting = ran("exited", { exitCode: 0 });
  type Mark = NonNullable<Parameters<typeof isUpdateShown>[1]>;
  const seen: Mark = { runId: FIRST, dismissed: false }, dismissed: Mark = { runId: FIRST, dismissed: "ended" };
  const whileWaiting: Mark = { runId: FIRST, dismissed: "waiting" }, earlier: Mark = { runId: SECOND, dismissed: "ended" };
  const rows: [string, MachineUpdateRun, Mark | undefined, boolean][] = [
    ["going", ran("running"), undefined, true], ["going, even if dismissed", ran("running"), dismissed, true],
    ["waiting for the report", waiting, seen, true], ["waiting in a new browser", waiting, undefined, true], ["waiting and dismissed", waiting, whileWaiting, false],
    ["failed after its waiting row was dismissed", failed, whileWaiting, true], ["updated after its waiting row was dismissed", updated, whileWaiting, false],
    ["failed", failed, undefined, true], ["failed after an earlier dismissed one", failed, earlier, true], ["failed and dismissed", failed, dismissed, false],
    ["updated and seen going", updated, seen, true], ["updated and dismissed", updated, dismissed, false], ["updated before this browser", updated, undefined, false],
  ];
  for (const [name, run, mark, shown] of rows) assert.equal(isUpdateShown(run, mark), shown, name);
});

const report: HarnessReport = {
  cairn: { status: "read", value: { version: "0.1.0", build: OLD, generation: 1 } }, claudeConfig: { status: "read", value: { commit: OLD, generation: 1, dirty: false } },
  claudeCode: { status: "read", value: { version: "2.0.0" } }, codex: { status: "read", value: { version: "0.1.0" } }, codexConfig: { status: "read", value: { commit: OLD, generation: 1, dirty: false } },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "not-set" } } },
};
const OTHER = "jetliner";
/** The story fleet with two machines behind the host, the first of them connected or away. */
function fleet(change: Partial<MachineFeed> = {}): FleetSnapshot {
  const current = { state: "current" } as const;
  const snapshot = storyFleet((rows) => rows);
  return { ...snapshot, feeds: snapshot.feeds.map((feed) => feed.machine !== NODE && feed.machine !== OTHER ? feed : { ...feed, feed: "live", since: null,
    actionCapabilities: ["terminal.run"], terminals: true, updateCommand: COMMAND,
    harness: { report, freshness: "current", drift: { cairn: { state: "behind" }, claudeConfig: current, claudeCode: current, codex: current } }, ...(feed.machine === NODE ? change : {}) }) };
}

async function withFleet(body: (page: Page) => Promise<void>, marks?: Record<string, { runId: string; dismissed: string }>, size = { width: 1280, height: 800 }): Promise<void> {
  const page = await openDashboardPage(browser, size, { route: "/settings", asks: 0, snapshot: fleet(),
    ...(marks === undefined ? {} : { prepare: async (context) => { await context.addInitScript((saved) => { localStorage.setItem("cairn.machine-updates", saved); }, JSON.stringify(marks)); } }) });
  try {
    await body(page);
  } finally {
    await closeDashboardPage(page);
  }
}
const receive = (page: Page, frame: Record<string, unknown>) => page.evaluate((reply) => window.storyAsks!.receive(reply), frame);
const listed = async (page: Page, ...runs: MachineUpdateRun[]) => {
  const { requestId } = (await sentFrames(page, "machine.update.subscribe")).at(-1)!;
  await receive(page, { type: "machine.update.list", requestId, runs });
};
const line = (page: Page) => page.locator('footer[aria-label="Machine feeds"] p').filter({ hasText: NODE });
const row = (page: Page) => page.getByRole("region", { name: "Machine updates" }).getByRole("listitem");
const push = (page: Page, change: Partial<MachineFeed>) => page.evaluate((next) => window.storyFleet!.push(next), fleet(change));

void test("a click opens the terminal in the panel, which stays while the machine is away and offers the update again after a failure", () =>
  withFleet(async (page) => {
    await listed(page);
    await line(page).getByRole("button", { name: "Update", exact: true }).click();
    await nextFrame(page, "machine.update.subscribe", 1);
    await listed(page);
    const run = await nextFrame(page, "machine.update.run");
    assert.equal(run.nodeId, NODE);
    await receive(page, { type: "machine.update.result", requestId: run.requestId, result: { kind: "run", run: ran("opening") } });
    await row(page).getByText("Opening a terminal").waitFor();
    await listed(page, ran("running"));
    await row(page).getByText("Answer any question in the terminal").waitFor();
    await page.locator("[data-ask-terminal]").waitFor();
    assert.equal(await line(page).getByRole("button", { name: "Update", exact: true }).count(), 0);
    assert.equal(await row(page).getByRole("button", { name: "Dismiss" }).count(), 0);
    await push(page, { feed: "unreachable", since: "2026-12-25T12:00:00.000Z" });
    await row(page).getByText("Waiting for the machine to come back").waitFor();
    await row(page).getByRole("button", { name: "Hide terminal" }).click();
    await row(page).getByRole("button", { name: "Open terminal" }).waitFor();
    assert.equal(await page.locator("[data-ask-terminal]").count(), 0);
    assert.equal(await page.getByRole("button", { name: "Copy update command" }).count(), 0);
    await push(page, {});
    await row(page).getByText("Answer any question in the terminal").waitFor();
    await row(page).getByRole("button", { name: "Close" }).click();
    assert.equal((await nextFrame(page, "terminal.close")).id, TERMINAL);
    await listed(page, ran("exited", { exitCode: 7 }));
    await row(page).getByText("Update failed (code 7)").waitFor();
    await nextFrame(page, "machine.update.output");
    // The connection drops before the reply, so the page reads the output again after it is back.
    await page.evaluate(() => window.storyAsks!.reconnectUpdates());
    await listed(page, ran("exited", { exitCode: 7 }));
    const output = await nextFrame(page, "machine.update.output", 1);
    await receive(page, { type: "machine.update.result", requestId: output.requestId, result: { kind: "output", nodeId: NODE, runId: FIRST, output: "no space left" } });
    await row(page).getByText("Output (code 7)").click();
    assert.equal(await row(page).locator("pre").innerText(), "no space left");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => { document.title = text; return Promise.resolve(); } } });
    });
    await row(page).getByRole("button", { name: "Copy update command" }).click();
    await row(page).getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(await page.title(), COMMAND);
    await push(page, { updateCommand: `${COMMAND} again` });
    await row(page).getByRole("button", { name: "Copy update command" }).click();
    await row(page).getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(await page.title(), `${COMMAND} again`);
    await row(page).getByRole("button", { name: "Update", exact: true }).click();
    await nextFrame(page, "machine.update.subscribe", 3);
    await listed(page, ran("exited", { exitCode: 7 }));
    assert.equal((await nextFrame(page, "machine.update.run", 1)).endedRunId, FIRST);
  }));

void test("Dismiss is remembered after a reload, and hides only the run it was clicked on", async () => {
  await withFleet(async (page) => {
    await listed(page, ran("exited", { exitCode: 0 }));
    await row(page).getByText("Waiting for the machine's report").waitFor();
    await row(page).getByRole("button", { name: "Dismiss" }).click();
    await row(page).waitFor({ state: "detached" });
    await listed(page, ran("ended"));
    await row(page).getByText("Ended with no exit code").waitFor();
    // Another tab dismissed another machine's row after this page read the saved ones.
    await page.evaluate((mark) => { localStorage.setItem("cairn.machine-updates", JSON.stringify(mark)); }, { [OTHER]: { runId: SECOND, dismissed: "ended" } });
    await row(page).getByRole("button", { name: "Dismiss" }).click();
    await row(page).waitFor({ state: "detached" });
    assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem("cairn.machine-updates")) ?? ""), 
      { [NODE]: { runId: FIRST, dismissed: "ended" }, [OTHER]: { runId: SECOND, dismissed: "ended" } });
  });
  await withFleet(async (page) => {
    await listed(page, ran("ended"));
    // The line's button works once the list was read, so an absent row is an answer.
    await line(page).getByRole("button", { name: "Update", exact: true, disabled: false }).waitFor();
    assert.equal(await row(page).count(), 0);
    await listed(page, ran("ended", { id: SECOND }));
    await row(page).getByText("Ended with no exit code").waitFor();
  }, { [NODE]: { runId: FIRST, dismissed: "ended" } });
});

void test("an update seen going shows that it is done, and seeing one never takes back its dismissal in another tab", () =>
  withFleet(async (page) => {
    await listed(page, ran("running", { id: SECOND }));
    await row(page).getByText("Answer any question in the terminal").waitFor();
    await listed(page, ran("exited", { id: SECOND, exitCode: 0, reportedBuild: WANTED }));
    await row(page).getByText("Updated").waitFor();
    // Another tab dismissed the next update while it waited, before this page heard of it.
    const saved = { [NODE]: { runId: FIRST, dismissed: "waiting" } };
    await page.evaluate((marks) => { localStorage.setItem("cairn.machine-updates", JSON.stringify(marks)); }, saved);
    await listed(page, ran("exited", { exitCode: 0 }), ran("running", { id: THIRD, nodeId: OTHER }));
    // The other machine's mark is written after this one's, so its presence shows that both were written.
    await page.waitForFunction((id) => localStorage.getItem("cairn.machine-updates")?.includes(id), THIRD);
    assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem("cairn.machine-updates")) ?? ""),
      { ...saved, [OTHER]: { runId: THIRD, dismissed: false } });
    assert.equal(await row(page).count(), 1);
    await listed(page, ran("ended"));
    await row(page).getByText("Ended with no exit code").waitFor();
  }));

void test("on a phone with agents waiting, an open installer output leaves the page below in reach", () =>
  withFleet(async (page) => {
    const waiting = fleet();
    await page.evaluate((next) => window.storyFleet!.push(next), { ...waiting,
      agents: waiting.agents.map((agent): AgentRow => ({ ...agent, liveness: "unknown", assignment: "question", questionId: `question-${agent.name}` })) });
    await listed(page, ran("exited", { exitCode: 7 }));
    const { requestId } = await nextFrame(page, "machine.update.output");
    await receive(page, { type: "machine.update.result", requestId, result: { kind: "output", nodeId: NODE, runId: FIRST, output: "installer line\n".repeat(80) } });
    await row(page).getByText("Output (code 7)").click();
    await row(page).locator("pre").waitFor();
    const updates = await page.getByRole("region", { name: "Machine updates" }).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return { share: element.getBoundingClientRect().height / window.innerHeight, scrolled: element.scrollTop > 0 };
    });
    assert.ok(updates.share <= 0.25, `the row takes ${String(updates.share)} of the height`);
    assert.equal(updates.scrolled, true);
    assert.ok((await page.locator("main").boundingBox())!.height > 0, "the page below is not squeezed out");
  }, undefined, { width: 360, height: 640 }));

void test("a refused click stays with its machine in the settings, and the row shows in the corpus pages too", () =>
  withFleet(async (page) => {
    await listed(page);
    const settings = page.getByRole("tabpanel");
    await page.getByRole("tab", { name: NODE }).click();
    await settings.getByRole("button", { name: "Update", exact: true }).click();
    await nextFrame(page, "machine.update.subscribe", 1);
    await listed(page);
    const run = await nextFrame(page, "machine.update.run");
    await receive(page, { type: "error", requestId: run.requestId, code: "machine-not-connected", message: "Machine cannot open a terminal" });
    await settings.getByText("Machine cannot open a terminal").waitFor();
    await page.getByRole("tab", { name: OTHER }).click();
    await settings.getByText(OTHER).first().waitFor();
    assert.equal(await settings.getByRole("button", { name: "Update", exact: true }).count(), 1);
    assert.equal(await settings.getByText("Machine cannot open a terminal").count(), 0);
    await listed(page, ran("running"));
    for (const path of ["/corpus", "/corpus/inbox"]) {
      await page.evaluate((next) => { window.dashboardHistory!.push(next); }, path);
      await page.locator(`[data-walk="${path === "/corpus" ? "corpus" : "inbox"}-machine-badge"]`).waitFor();
      await row(page).getByText("Answer any question in the terminal").waitFor();
    }
  }));
