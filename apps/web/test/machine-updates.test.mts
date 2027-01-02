import assert from "node:assert/strict";
import test from "node:test";
import { clientMessageSchema, parseServerMessage, type ClientMessage, type MachineUpdateRun } from "@cairn/contract";
import type { Page } from "playwright";
import { updateLine, updateReason } from "@cairn/contract";
import { createMachineUpdateTransport } from "../src/features/transport/machine-updates.ts";
import { isUpdateShown, UPDATED_NOTICE_TTL_MS, updatedBuildLabel, updateOffer, useSeenUpdates, type UpdatableMachine } from "../src/shared/fleet/machine-updates.ts";
import { closeDashboardPage, openDashboardPage, storyFleet } from "./support/fleet-dashboard-page.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { nextFrame, sentFrames } from "./support/ask-page.mts";
import type { HarnessReport } from "@cairn/contract/fleet";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";

launchBrowser();

const NODE = "mac";
const [FIRST, SECOND, TERMINAL] = ["1", "2", "3"].map((digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string];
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
  const click = client.run(NODE, WANTED, FIRST);
  assert.deepEqual(sent.map(({ type }) => type), ["machine.update.subscribe", "machine.update.subscribe"]);
  list(ran("ended"));
  await turn();
  const run = sent[2];
  assert.equal(run?.type, "machine.update.run");
  assert.deepEqual([run.nodeId, run.build, run.endedRunId, run.runId === FIRST], [NODE, WANTED, FIRST, false]);
  const started = ran("opening", { id: run.runId });
  receive({ type: "machine.update.result", requestId: lastId(), result: { kind: "run", run: started } });
  assert.deepEqual(await click, started);
  assert.deepEqual(client.view(), { connected: true, runs: [started] });
});

void test("a click on a connection that takes the frame and answers nothing sends no run, and a refusal answers its words", async () => {
  const dead = connected();
  dead.list();
  const held = dead.client.run(NODE, WANTED, undefined);
  await turn();
  dead.transport.disconnect();
  assert.equal(await held, "Not confirmed");
  assert.equal(dead.sent.some(({ type }) => type === "machine.update.run"), false);
  for (const [code, message, shown] of [["machine-not-connected", "Machine cannot open a terminal", "Machine cannot open a terminal"],
    ["unauthorized", "Operator sign-in required", "Sign in again"]]) {
    const { client, list, receive, lastId } = connected();
    const click = client.run(NODE, WANTED, undefined);
    list();
    await turn();
    receive({ type: "error", requestId: lastId(), code, message });
    assert.equal(await click, shown);
  }
});

void test("a lost connection and an ended sign-in keep the going run in view, and a late reply never sets it back", async () => {
  const { transport, client, receive, list, lastId } = connected();
  const click = client.run(NODE, WANTED, undefined);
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

void test("each state of an update reads in a few words, and an unusable folder says what to do", () => {
  const lines: [string, MachineUpdateRun, string, string?][] = [
    ["opening", ran("opening"), "Updating"],
    ["running", ran("running"), "Updating"],
    ["exit code 0 before the report", ran("exited", { exitCode: 0 }), "Updating"],
    ["the wanted build reported", ran("exited", { exitCode: 0, reportedBuild: WANTED }), "Updated"],
    ["the old build reported", ran("exited", { exitCode: 0, reportedBuild: OLD }), "Still on build bbbbbbb"],
    ["the installer failed", ran("exited", { exitCode: 7 }), "Update failed (code 7)"],
    ["the terminal was lost", ran("ended"), "Terminal closed early"],
    ["no exit code", ran("exited"), "Terminal closed early"],
    ["no folder for terminals", ran("not-started", { note: "Folder is invalid" }), "Update did not start", "Copy the command and run it on that machine"],
  ];
  for (const [name, run, line, reason] of lines) assert.deepEqual([updateLine(run), updateReason(run, true)], [line, reason], name);
  assert.equal(updateReason(ran("not-started", { note: "Folder is invalid" }), false), undefined, "no command to copy");
  assert.equal(updateLine(ran("exited", { exitCode: 7, reportedBuild: WANTED })), "Update failed (code 7)", "installer failed");
});

void test("the host's command and block decide an offer, and a going update takes it away", () => {
  const offers: [string, UpdatableMachine | undefined, MachineUpdateRun | undefined, "run" | "copy" | undefined][] = [
    ["behind and connected", behind, undefined, "run"],
    ["no command: newer, unknown order, Linux", { ...behind, updateCommand: undefined }, undefined, undefined],
    ["offline", { ...behind, feed: "unreachable" }, undefined, "copy"],
    ["cannot open a terminal", { ...behind, updateBlocked: "no-terminal" }, undefined, "copy"],
    ["needs the Mac password", { ...behind, updateBlocked: "mac-password" }, undefined, "copy"],
    ["the host says it is updating", { ...behind, updateBlocked: "updating" }, undefined, undefined],
    ["held back by a move", { ...behind, updateBlocked: "moving" }, undefined, undefined],
    ["held back, nobody can tell", { ...behind, updateBlocked: "move-unknown" }, undefined, undefined],
    ["going, ahead of the status", behind, ran("running"), undefined],
    ["failed", behind, ran("exited", { exitCode: 7 }), "run"],
  ];
  for (const [name, machine, run, offer] of offers) assert.equal(updateOffer(machine, run), offer, name);
});

void test("a finished update reads Updated only where it was seen going", () => {
  const updated = ran("exited", { exitCode: 0, reportedBuild: WANTED });
  assert.deepEqual([isUpdateShown(updated, FIRST), isUpdateShown(updated, SECOND), isUpdateShown(updated, undefined)], [true, false, false]);
  assert.equal(isUpdateShown(ran("ended"), undefined), true, "a failure is news in any browser");
});

void test("a finished update hides once dismissed or past its five-minute window, while failures stay shown", () => {
  const updated = ran("exited", { exitCode: 0, reportedBuild: WANTED });
  assert.equal(updatedBuildLabel(updated), "Updated to aaaaaaa");
  assert.equal(updatedBuildLabel({ wantedBuild: WANTED, reportedBuild: "" }), "Updated to aaaaaaa");
  assert.equal(updatedBuildLabel({ wantedBuild: "v1.2.3-rc1", reportedBuild: "v1.2.3-rc1" }), "Updated to v1.2.3-rc1");
  assert.equal(updatedBuildLabel({ wantedBuild: "", reportedBuild: undefined }), "Updated");
  assert.equal(isUpdateShown(updated, { runId: FIRST, completedAt: 1_000 }, 1_000 + UPDATED_NOTICE_TTL_MS - 1), true);
  assert.equal(isUpdateShown(updated, { runId: FIRST, completedAt: 1_000 }, 1_000 + UPDATED_NOTICE_TTL_MS), false);
  assert.equal(isUpdateShown(updated, { runId: FIRST, completedAt: 9_999_999_999_999 }, 1_000), true);
  assert.equal(isUpdateShown(updated, { runId: FIRST, completedAt: 1_000, dismissed: true }, 1_000), false);
  assert.equal(isUpdateShown(ran("exited", { exitCode: 7 }), { runId: FIRST, completedAt: 1_000, dismissed: true }, 1_000 + UPDATED_NOTICE_TTL_MS), true);
  assert.equal(isUpdateShown(ran("running"), { runId: FIRST, completedAt: 1_000, dismissed: true }, 1_000 + UPDATED_NOTICE_TTL_MS), true);
  // Dismissing an older run must not clobber a newer run recorded for the same machine.
  useSeenUpdates.setState({ seen: { [NODE]: { runId: SECOND } } });
  useSeenUpdates.getState().dismiss(NODE, FIRST, 1_000);
  assert.equal(useSeenUpdates.getState().seen[NODE]?.runId, SECOND);
  assert.notEqual(useSeenUpdates.getState().seen[NODE]?.dismissed, true);
  useSeenUpdates.setState({ seen: {} });
});

void test("CAI-8300: a missing program can be dismissed for its update", () => {
  const run = ran("exited", { exitCode: 0, reportedBuild: WANTED, check: { state: "passed", reason: "Claude is missing" } });
  assert.equal(isUpdateShown(run, { runId: FIRST, completedAt: 1_000 }, 1_000 + UPDATED_NOTICE_TTL_MS), true);
  assert.equal(isUpdateShown(run, { runId: FIRST, completedAt: 1_000, dismissed: true }, 1_000), false);
});

void test("CAI-8300: dismissing a notice with another run saved hides only the clicked run", () => {
  const run = ran("exited", { exitCode: 0, reportedBuild: WANTED, check: { state: "passed", reason: "Claude is missing" } });
  useSeenUpdates.setState({ seen: { [NODE]: { runId: SECOND } } });
  useSeenUpdates.getState().dismiss(NODE, FIRST, 1_000);
  const seen = useSeenUpdates.getState().seen[NODE];
  assert.equal(isUpdateShown(run, seen, 1_000), false);
  const restored = JSON.parse(JSON.stringify(seen)) as typeof seen;
  assert.equal(isUpdateShown(run, restored, 1_000), false);
  assert.equal(isUpdateShown({ ...run, id: SECOND }, seen, 1_000), true);
  useSeenUpdates.setState({ seen: {} });
});

void test("CAI-8300: a hidden missing notice does not keep an offered or held row", () => {
  const run = ran("exited", { exitCode: 0, reportedBuild: WANTED, check: { state: "passed", reason: "Claude is missing" } });
  const machines = [behind, { ...behind, updateBlocked: "moving" as const }];
  assert.deepEqual(machines.map(machine => isUpdateShown(run, undefined, 1_000, machine)), [false, false]);
});

const report: HarnessReport = {
  cairn: { status: "read", value: { version: "0.1.0", build: OLD, generation: 1 } }, agentConfig: { status: "read", value: { result: "success", commit: OLD, time: "2026-12-26T21:00:00.000Z", reason: "" } },
  claudeCode: { status: "read", value: { version: "2.0.0" } }, codex: { status: "read", value: { version: "0.1.0" } },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "not-set" } } },
};
const OTHER = "jetliner";
/** The story fleet with two machines behind the host, the first of them connected or away. */
function fleet(change: Partial<MachineFeed> = {}): FleetSnapshot {
  const current = { state: "current" } as const;
  const snapshot = storyFleet((rows) => rows);
  return { ...snapshot, feeds: snapshot.feeds.map((feed) => feed.machine !== NODE && feed.machine !== OTHER ? feed : { ...feed, feed: "live", since: null,
    actionCapabilities: ["terminal.run"], terminals: true, updateCommand: COMMAND, updateBuild: WANTED,
    harness: { report, freshness: "current", drift: { cairn: { state: "behind" }, agentConfig: current, claudeCode: current, codex: current } }, ...(feed.machine === NODE ? change : {}) }) };
}

const SEEN_KEY = "cairn.machine-updates-seen";

type Load = Readonly<{ saved?: string; readOnly?: true; clock?: true; snapshot?: FleetSnapshot; route?: string; width?: number }>;
/** `saved` is what an earlier load of the same browser left in storage; `readOnly` storage counts and refuses writes. */
/** The same fleet with nothing behind, so only the update itself keeps a machine's line. */
function notBehind(): FleetSnapshot {
  const snapshot = fleet();
  const current = { state: "current" } as const;
  return { ...snapshot, feeds: snapshot.feeds.map((feed) => feed.harness === undefined ? feed
    : { ...feed, harness: { ...feed.harness, drift: { ...feed.harness.drift, cairn: current } } }) };
}

async function withFleet(body: (page: Page) => Promise<void>, { saved, readOnly, clock, snapshot = fleet(), route = "/agents/new", width = 1280 }: Load = {}): Promise<void> {
  const page = await openDashboardPage(browser, { width, height: 800 }, { route, asks: 0, snapshot,
    ...(saved === undefined && clock !== true ? {} : { prepare: async (context) => {
      if (clock === true) await context.clock.install();
      if (saved === undefined) return;
      await context.addInitScript(([key, value, refuses]) => {
        localStorage.setItem(key!, value!);
        if (refuses !== "yes") return;
        const write = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")!.value as Storage["setItem"];
        Storage.prototype.setItem = function (name: string, text: string): void {
          if (name !== key) return write.call(this, name, text);
          document.documentElement.dataset.refusedWrites = String(Number(document.documentElement.dataset.refusedWrites ?? 0) + 1);
          throw new Error("Storage is full");
        };
      }, [SEEN_KEY, saved, readOnly === true ? "yes" : undefined]);
    } }) });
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
const line = (page: Page) => page.locator('footer[aria-label="Machine feeds"] .fleet-rail__foot-line').filter({ hasText: NODE });
const push = (page: Page, change: Partial<MachineFeed>) => page.evaluate((next) => window.storyFleet!.push(next), fleet(change));

void test("an update stands on the machine's line, with a link to its terminal and no Close, and a lost terminal offers it again", () =>
  withFleet(async (page) => {
    await listed(page);
    await line(page).getByRole("button", { name: "Update", exact: true }).click();
    await nextFrame(page, "machine.update.subscribe", 1);
    await listed(page);
    const run = await nextFrame(page, "machine.update.run");
    assert.deepEqual([run.nodeId, run.build], [NODE, WANTED]);
    await receive(page, { type: "machine.update.result", requestId: run.requestId, result: { kind: "run", run: ran("running") } });
    await line(page).getByText("Updating").waitFor();
    assert.equal(await line(page).getByRole("link", { name: "Open terminal" }).getAttribute("href"), `/terminals/${TERMINAL}`);
    assert.equal(await line(page).getByRole("button").count(), 0);
    assert.equal(await page.locator("[data-ask-terminal]").count(), 0, "nothing opens by itself");
    await listed(page, ran("ended"));
    await line(page).getByText("Terminal closed early").waitFor();
    await line(page).getByRole("button", { name: "Update", exact: true }).click();
    await nextFrame(page, "machine.update.subscribe", 2);
    await listed(page, ran("ended"));
    const again = await nextFrame(page, "machine.update.run", 1);
    assert.equal(again.endedRunId, FIRST);
    await receive(page, { type: "error", requestId: again.requestId, code: "validation-failed", message: "New build. Click Update again" });
    await line(page).getByRole("alert").getByText("New build. Click Update again").waitFor();
  }));

void test("a failed installer's output is read again after a lost connection", () =>
  withFleet(async (page) => {
    await listed(page, ran("exited", { exitCode: 7 }));
    await line(page).getByText("Update failed (code 7)").waitFor();
    await nextFrame(page, "machine.update.output");
    await page.evaluate(() => window.storyAsks!.reconnectUpdates());
    await listed(page, ran("exited", { exitCode: 7 }));
    const output = await nextFrame(page, "machine.update.output", 1);
    await receive(page, { type: "machine.update.result", requestId: output.requestId, result: { kind: "output", nodeId: NODE, runId: FIRST, output: "no space left" } });
    await line(page).getByText("Output (code 7)").click();
    assert.equal(await line(page).locator("pre").innerText(), "no space left");
  }));

void test("a Mac with system services shows why and the command, on its line and in Settings", () =>
  withFleet(async (page) => {
    await listed(page);
    await push(page, { updateBlocked: "mac-password" });
    await line(page).getByText("Needs the Mac password").waitFor();
    assert.equal(await line(page).getByRole("button", { name: "Update", exact: true }).count(), 0);
    await line(page).getByRole("button", { name: "Copy update command" }).waitFor();
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
    await page.getByRole("tab", { name: NODE }).click();
    await page.getByRole("tabpanel").getByText("Needs the Mac password").waitFor();
  }));

void test("while a move is running a machine's line says so, with no Update and no command to copy", () =>
  withFleet(async (page) => {
    await listed(page);
    await push(page, { updateBlocked: "moving" });
    await line(page).getByText("A move is running").waitFor();
    assert.equal(await line(page).getByRole("button").count(), 0);
  }));

void test("a machine that runs no commands says so on its line, beside the command to copy", () =>
  withFleet(async (page) => {
    await listed(page);
    await push(page, { updateBlocked: "no-terminal" });
    await line(page).getByText("Can't run commands").waitFor();
    assert.equal(await line(page).getByRole("button", { name: "Update", exact: true }).count(), 0);
    await line(page).getByRole("button", { name: "Copy update command" }).waitFor();
  }));

void test("Updated survives a reload in the browser that saw the update going", async () => {
  let saved: string | null = null;
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    saved = await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY);
  });
  assert.ok(saved, "the going run is kept in the browser");
  // The machine is on the new build by then, so the host offers it nothing.
  const current = fleet();
  const reloaded = { ...current, feeds: current.feeds.map((feed) => {
    const offered = { ...feed };
    delete offered.updateCommand;
    delete offered.updateBuild;
    return offered;
  }) };
  await withFleet(async (page) => {
    await listed(page, ran("exited", { exitCode: 0, reportedBuild: WANTED }));
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    assert.equal(await line(page).getByRole("button", { name: "Update", exact: true }).count(), 0);
    await line(page).getByRole("button", { name: `Dismiss update for ${NODE}`, exact: true }).waitFor();
  }, { saved, snapshot: reloaded });
});

/** How many update lines the home page lists at this width, once the first one reads Updating. */
async function homeLines(width: number): Promise<number> {
  let lines = 0;
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    const list = page.getByRole("list", { name: "Machine updates" });
    await list.getByText("Updating").waitFor();
    lines = await list.getByRole("listitem").count();
  }, { route: "/", width });
  return lines;
}

void test("the home page shows each update's line on a desktop and on a phone", async () => {
  assert.deepEqual([await homeLines(1280), await homeLines(390)], [1, 1]);
});

void test("a held update stays visible but cannot run until its machine reports", async () => {
  const page = await openDashboardPage(browser, { width: 1280, height: 800 }, { route: "/", asks: 0, snapshot: fleet(), wire: "fleet" });
  try {
    await listed(page, ran("ended"));
    const button = page.getByRole("list", { name: "Machine updates" }).getByRole("button", { name: "Update", exact: true });
    await button.waitFor(); assert.equal(await button.isEnabled(), true);
    await page.evaluate(() => window.storyFleet!.disconnect());
    assert.equal(await button.isVisible(), true); assert.equal(await button.isDisabled(), true);
    await page.evaluate(() => window.storyFleet!.reconnect());
    assert.equal(await button.isDisabled(), true);
    await page.evaluate(({ nodeId, command, build }) => window.storyFleet!.receive({ type: "agent.feed.status", nodeId, status: "feed-available", actionCapabilities: ["terminal.run"], updateCommand: command, updateBuild: build }), { nodeId: NODE, command: COMMAND, build: WANTED });
    assert.equal(await button.isEnabled(), true);
  } finally { await closeDashboardPage(page); }
});

void test("a machine that is not behind keeps its line while it updates, and a list that cannot be read says so there", () =>
  withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await page.evaluate(() => window.storyAsks!.reconnectUpdates());
    const { requestId } = (await sentFrames(page, "machine.update.subscribe")).at(-1)!;
    await receive(page, { type: "error", requestId, code: "internal", message: "Machine updates unavailable" });
    await line(page).getByText("Machine updates unavailable").waitFor();
    assert.equal(await line(page).getByText("Updating").count(), 0);
  }, { snapshot: notBehind() }));

void test("a host that stops saying updating gives the Update button back", () =>
  withFleet(async (page) => {
    await listed(page);
    await push(page, { updateBlocked: "updating" });
    await line(page).getByText("Updating").waitFor();
    await push(page, {});
    await line(page).getByRole("button", { name: "Update", exact: true }).waitFor();
    assert.equal(await line(page).getByText("Updating").count(), 0);
  }));

void test("two updates at once in a browser that cannot save settle their marks", () =>
  withFleet(async (page) => {
    // One after the other: marks written in the same render cannot chase each other.
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, ran("running"), ran("running", { id: SECOND, nodeId: OTHER }));
    await page.locator('footer[aria-label="Machine feeds"] .fleet-rail__foot-line').filter({ hasText: OTHER }).getByText("Updating").waitFor();
    const writes = Number(await page.evaluate(() => document.documentElement.dataset.refusedWrites));
    // Each place that shows a line marks its run once. Marks that undo each other never stop.
    assert.ok(writes >= 2 && writes < 10, `refused writes: ${String(writes)}`);
  }, { saved: JSON.stringify({ [NODE]: "old", [OTHER]: "old" }), readOnly: true }));

void test("a failed line goes once the host has no update for that machine", () =>
  withFleet(async (page) => {
    await listed(page, ran("exited", { exitCode: 7 }));
    await line(page).getByText("Update failed (code 7)").waitFor();
    const current = notBehind();
    await page.evaluate((next) => window.storyFleet!.push(next), { ...current, feeds: current.feeds.map((feed) => {
      const offered = { ...feed };
      delete offered.updateCommand;
      delete offered.updateBuild;
      return offered;
    }) });
    await line(page).waitFor({ state: "detached" });
    assert.equal(await page.getByText("Update failed (code 7)").count(), 0);
  }));

void test("an updated machine offers Dismiss and stays hidden after dismissing", () =>
  withFleet(async (page) => {
    const current = notBehind();
    await page.evaluate((next) => window.storyFleet!.push(next), { ...current, feeds: current.feeds.map((feed) => {
      const offered = { ...feed };
      delete offered.updateCommand;
      delete offered.updateBuild;
      return offered;
    }) });
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, ran("exited", { exitCode: 0, reportedBuild: WANTED, check: { state: "passed" } }));
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    assert.equal(await line(page).getByRole("button", { name: `Dismiss update for ${NODE}` }).count(), 1);
    await line(page).getByRole("button", { name: `Dismiss update for ${NODE}` }).click();
    await line(page).waitFor({ state: "detached" });
    await listed(page, ran("exited", { exitCode: 0, reportedBuild: WANTED, check: { state: "passed" } }));
    assert.equal(await line(page).count(), 0);
  }));

function updatedSnapshot(): FleetSnapshot {
  const current = notBehind();
  return { ...current, feeds: current.feeds.map((feed) => {
    const offered = { ...feed };
    delete offered.updateCommand;
    delete offered.updateBuild;
    return offered;
  }) };
}

void test("a finished update shows its build in success ink, clears on Dismiss across reloads, and auto-clears after five minutes", async () => {
  const updatedRun = ran("exited", { exitCode: 0, reportedBuild: WANTED });

  // 1. Auto-expiry and non-warning styling in the rail footer.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, updatedRun);
    const status = line(page).getByRole("status").getByText("Updated to aaaaaaa");
    await status.waitFor();
    const colors = await line(page).evaluate((row) => {
      const probe = (token: string): string => {
        const el = document.createElement("span");
        el.style.color = `var(${token})`;
        document.body.append(el);
        const value = getComputedStyle(el).color;
        el.remove();
        return value;
      };
      const statusEl = row.querySelector('[role="status"]');
      return {
        rowColor: getComputedStyle(row).color,
        statusColor: statusEl === null ? "" : getComputedStyle(statusEl).color,
        caution: probe("--color-caution"),
        ok: probe("--color-ok"),
      };
    });
    assert.notEqual(colors.rowColor, colors.caution, "a healthy updated row must not use warning color");
    assert.equal(colors.statusColor, colors.ok, "Updated status uses success ink");
    await line(page).getByRole("button", { name: `Dismiss update for ${NODE}` }).focus();
    await page.clock.fastForward(UPDATED_NOTICE_TTL_MS);
    await line(page).waitFor({ state: "detached" });
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "expiry retains focus");
  }, { clock: true, snapshot: updatedSnapshot() });

  // 2. Manual keyboard Dismiss on the home page preserves focus off document.body and persists across reloads.
  let savedAfterDismiss: string | null = null;
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    const list = page.getByRole("list", { name: "Machine updates" });
    await list.getByText("Updating").waitFor();
    await listed(page, updatedRun);
    await list.getByText("Updated to aaaaaaa").waitFor();
    const dismissButton = list.getByRole("button", { name: `Dismiss update for ${NODE}`, exact: true });
    await dismissButton.focus();
    await page.keyboard.press("Enter");
    await list.waitFor({ state: "detached" });
    const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
    assert.notEqual(activeTag, "", "focus remains on a surviving element");
    assert.notEqual(activeTag, "BODY", "keyboard dismissal does not drop focus to document.body");
    savedAfterDismiss = await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY);
  }, { route: "/", snapshot: updatedSnapshot() });
  assert.ok(savedAfterDismiss, "dismissal is saved in storage");
  await withFleet(async (page) => {
    await listed(page, updatedRun);
    assert.equal(await page.getByRole("list", { name: "Machine updates" }).count(), 0);
  }, { route: "/", saved: savedAfterDismiss, snapshot: updatedSnapshot() });
});

void test("a finished update syncs dismissal and completion from another tab and keeps in-memory runs under read-only storage", async () => {
  const updatedRun = ran("exited", { exitCode: 0, reportedBuild: WANTED });

  // 1. Storage event from another tab immediately clears a dismissed confirmation.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    const list = page.getByRole("list", { name: "Machine updates" });
    await list.getByText("Updating").waitFor();
    await listed(page, updatedRun);
    await list.getByText("Updated to aaaaaaa").waitFor();
    await list.getByRole("button", { name: `Dismiss update for ${NODE}` }).focus();
    await page.evaluate(([key, node, runId]) => {
      const next = JSON.stringify({ [node!]: { runId, completedAt: Date.now(), dismissed: true } });
      localStorage.setItem(key!, next);
      window.dispatchEvent(new StorageEvent("storage", { key: key!, newValue: next }));
    }, [SEEN_KEY, NODE, FIRST]);
    await list.waitFor({ state: "detached" });
    assert.equal(await list.count(), 0);
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "cross-tab dismissal retains focus");
  }, { route: "/", snapshot: updatedSnapshot() });

  // 2. Cross-tab completion timestamp delivered via storage event re-arms expiry to the earlier completedAt.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, updatedRun);
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    await page.evaluate(([key, node, runId, ttl]) => {
      const earlier = Date.now() - Number(ttl) + 10_000;
      const next = JSON.stringify({ [node!]: { runId, completedAt: earlier } });
      localStorage.setItem(key!, next);
      window.dispatchEvent(new StorageEvent("storage", { key: key!, newValue: next }));
    }, [SEEN_KEY, NODE, FIRST, String(UPDATED_NOTICE_TTL_MS)]);
    await page.clock.fastForward(10_000);
    await line(page).waitFor({ state: "detached" });
    assert.equal(await line(page).count(), 0);
  }, { clock: true, snapshot: updatedSnapshot() });

  // 3. markCompleted adopts an already-dismissed entry written by another tab.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    const list = page.getByRole("list", { name: "Machine updates" });
    await list.getByText("Updating").waitFor();
    await page.evaluate(([key, node, runId]) => {
      const next = JSON.stringify({ [node!]: { runId, completedAt: Date.now(), dismissed: true } });
      localStorage.setItem(key!, next);
    }, [SEEN_KEY, NODE, FIRST]);
    await listed(page, updatedRun);
    await list.waitFor({ state: "detached" });
    assert.equal(await list.count(), 0);
  }, { route: "/", snapshot: updatedSnapshot() });

  // 4. Under read-only storage, a second machine's update and an incoming storage event do not wipe the first machine's unsaved run.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, ran("running"), ran("running", { id: SECOND, nodeId: OTHER }));
    await page.locator('footer[aria-label="Machine feeds"] .fleet-rail__foot-line').filter({ hasText: OTHER }).getByText("Updating").waitFor();
    await page.evaluate((key) => {
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
    }, SEEN_KEY);
    await listed(page, updatedRun, ran("running", { id: SECOND, nodeId: OTHER }));
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    assert.equal(await line(page).getByText("Updated to aaaaaaa").count(), 1);
  }, { saved: JSON.stringify({ [NODE]: "old", [OTHER]: "old" }), readOnly: true, snapshot: updatedSnapshot() });

  await withFleet(async (page) => {
    const result = await page.evaluate(async ([key, node, other, first, second]) => {
      const modulePath = "/src/shared/fleet/machine-updates.ts";
      const { useSeenUpdates } = await import(/* @vite-ignore */ modulePath) as typeof import("../src/shared/fleet/machine-updates.ts");
      const old = { [node!]: { runId: "old" }, [other!]: { runId: "old" } };
      localStorage.setItem(key!, JSON.stringify(old));
      useSeenUpdates.setState({ seen: old });
      const write = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")!.value as Storage["setItem"];
      Storage.prototype.setItem = function (): void { throw new Error("Storage is full"); };
      try {
        useSeenUpdates.getState().see(node!, first!);
      } finally {
        Storage.prototype.setItem = write;
      }
      const remote = JSON.stringify({ [other!]: { runId: second } });
      localStorage.setItem(key!, remote);
      window.dispatchEvent(new StorageEvent("storage", { key: key!, newValue: remote }));
      const afterFailure = useSeenUpdates.getState().seen;
      useSeenUpdates.getState().see(other!, second!);
      localStorage.setItem(key!, remote);
      window.dispatchEvent(new StorageEvent("storage", { key: key!, newValue: remote }));
      return { afterFailure, afterOmission: useSeenUpdates.getState().seen };
    }, [SEEN_KEY, NODE, OTHER, FIRST, SECOND]);
    assert.equal(result.afterFailure[NODE]?.runId, FIRST, "unsaved machine remains local");
    assert.equal(result.afterFailure[OTHER]?.runId, SECOND, "other machine adopts remote run");
    assert.equal(result.afterOmission[NODE]?.runId, FIRST, "missing remote entry keeps local run");
  }, { snapshot: updatedSnapshot() });
});

void test("far-future completedAt, backward clock steps, and JSON array storage payloads are bounded safely", async () => {
  const updatedRun = ran("exited", { exitCode: 0, reportedBuild: WANTED });

  // 1. Far-future completedAt is clamped once on load and expires after UPDATED_NOTICE_TTL_MS without sliding forward.
  let savedAfterExpiry: string | null = null;
  let expiryTime = 0;
  await withFleet(async (page) => {
    await listed(page, updatedRun);
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    const clamped = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Record<string, { completedAt: number }>, SEEN_KEY);
    assert.ok(clamped[NODE]);
    assert.ok(clamped[NODE].completedAt <= await page.evaluate(() => Date.now()), "clamped timestamp is saved");
    await page.clock.fastForward(UPDATED_NOTICE_TTL_MS);
    await line(page).waitFor({ state: "detached" });
    assert.equal(await line(page).count(), 0);
    expiryTime = await page.evaluate(() => Date.now());
    savedAfterExpiry = await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY);
  }, { clock: true, saved: JSON.stringify({ [NODE]: { runId: FIRST, completedAt: 9_999_999_999_999 } }), snapshot: updatedSnapshot() });
  assert.ok(savedAfterExpiry);
  await withFleet(async (page) => {
    await page.clock.setSystemTime(expiryTime);
    await listed(page, updatedRun);
    assert.equal(await line(page).count(), 0, "expired notice stays gone on reload");
  }, { clock: true, saved: savedAfterExpiry, snapshot: updatedSnapshot() });

  await withFleet(async (page) => {
    const repaired = await page.evaluate(async ([key, node, runId, ttl]) => {
      const modulePath = "/src/shared/fleet/machine-updates.ts";
      const store = (await import(/* @vite-ignore */ modulePath) as typeof import("../src/shared/fleet/machine-updates.ts")).useSeenUpdates;
      const now = Date.now();
      const future = { [node!]: { runId: runId!, completedAt: now + Number(ttl) } };
      localStorage.setItem(key!, JSON.stringify(future));
      store.setState({ seen: future });
      store.getState().markCompleted(node!, runId!, now);
      const saved = JSON.parse(localStorage.getItem(key!)!) as Record<string, { completedAt: number }>;
      return saved[node!]?.completedAt;
    }, [SEEN_KEY, NODE, FIRST, String(UPDATED_NOTICE_TTL_MS)]);
    assert.ok(repaired !== undefined && repaired <= await page.evaluate(() => Date.now()), "markCompleted saves the repaired timestamp");
  }, { clock: true, snapshot: updatedSnapshot() });

  // 2. Backward clock step causes the initial timer to fire early; [nextExpiry, tick] re-arms for the remaining time.
  await withFleet(async (page) => {
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    await listed(page, updatedRun);
    await line(page).getByText("Updated to aaaaaaa").waitFor();
    const now = await page.evaluate(() => Date.now());
    await page.clock.setSystemTime(now - 60_000);
    await page.clock.runFor(UPDATED_NOTICE_TTL_MS);
    assert.equal(await line(page).getByText("Updated to aaaaaaa").count(), 1, "still visible when timer fires 60s early");
    await page.clock.runFor(60_000);
    assert.equal(await line(page).count(), 0);
  }, { clock: true, snapshot: updatedSnapshot() });

  // 3. JSON array payload in localStorage is rejected rather than matching a run.
  await withFleet(async (page) => {
    await listed(page, updatedRun);
    assert.equal(await line(page).count(), 0);
    await listed(page, ran("running"));
    await line(page).getByText("Updating").waitFor();
    const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>, SEEN_KEY);
    assert.equal(Object.hasOwn(stored, "0"), false, "array index is not adopted as a machine");
  }, { saved: JSON.stringify([FIRST]), snapshot: updatedSnapshot() });
});
