import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { pausedSeatIds, ReviewAdmission, reviewPanelProfile, reviewPanelRoster } from "@cairn/critic-harness";
import { activateReviewAdmission } from "../src/review-panel/activate.ts";
import { runCalibrationCommand } from "../src/review-panel/calibration.ts";
import { launchSeat, panelPreparationGate, panelSeatGate, runCalibrationPanel, runReviewPanelCommand } from "../src/review-panel/command.ts";
import { parseReviewPanelOptions } from "../src/review-panel/options.ts";
import { openSeatLogins, readSeatLogin } from "../src/review-panel/seat-login.ts";
import { roundStopReason, stoppedSeatOutcome } from "../src/review-panel/round-stop.ts";

const windows = { skip: process.platform !== "win32" };

void test("A failed Windows seat preparation leaves another seat running", async () => {
  const panel = new AbortController();
  const failed = new Error("Preparation output exceeded its limit");
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch(_request, signal, start, role) {
      assert.equal(role, "preparation");
      signal.throwIfAborted();
      return Promise.resolve(start(() => {}));
    },
  };
  const prepare = (seat: string) => panelPreparationGate(admission, "fixture-round", panel.signal, panel,
    { deadline: 100, unverifiedDrain: () => assert.fail("Verified preparation reported unverified drain") }, seat);
  const healthy = prepare("sonnet")(async () => {
    entered.resolve();
    const result = await finish.promise;
    panel.signal.throwIfAborted();
    return result;
  });
  await entered.promise;
  try { await assert.rejects(prepare("codex")(() => Promise.reject(failed)), error => error === failed); }
  finally { finish.resolve("sonnet still running"); }
  assert.equal(await healthy, "sonnet still running");
  assert.equal(panel.signal.aborted, false);
  const unsettled = panelPreparationGate(admission, "fixture-round", panel.signal, panel, undefined, "codex");
  await assert.rejects(unsettled(() => Promise.reject(failed)), error => error === failed);
  const exit = { status: "harness_error", reason: "Seat exit unverified" } as const;
  assert.deepEqual([roundStopReason(panel.signal), stoppedSeatOutcome(exit, panel.signal, "codex")],
    ["Seat preparation failed for seat codex", exit]);
});

void test("Windows panel defaults to the CLI seats and any direct seat that is not paused", windows, () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "fixture-round"];
  const parse = (...extra: string[]) => {
    const options = parseReviewPanelOptions([...args, ...extra]);
    assert.ok(options !== "help");
    return options.seats.map(seat => seat.id);
  };
  const neon = pausedSeatIds.includes("gemini-4-neon") ? [] : ["gemini-4-neon"];
  assert.deepEqual(parse(), ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra", ...neon, "sonnet", "conventions"]);
  assert.deepEqual(parse("--exclude", "sonnet"), ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra", ...neon, "conventions"]);
  assert.deepEqual(parse("--include", "musewonder-1.0"), ["musewonder-1.0"]);
});

void test("Windows seat transport refusal settles only the seat and admission failure aborts the panel", windows, async () => {
  const panel = new AbortController();
  const refusal = new Error("Seat request was refused");
  const failure = new Error("Admission refused the worker");
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch(_request, _signal, start, role) {
      assert.equal(role, "seat");
      return Promise.resolve(start(() => { throw failure; }));
    },
  };
  const gate = panelSeatGate(admission, "fixture", panel.signal, panel, "gemini-4-neon", () => {});
  await assert.rejects(gate(() => { throw refusal; }), error => error === refusal);
  assert.equal(panel.signal.aborted, false);
  await assert.rejects(gate(record => record(42)), error => error === failure);
  const reason = panel.signal.reason as Error;
  assert.deepEqual([reason.message, reason.cause], ["Launch refused for seat gemini-4-neon", failure]);
});

void test("Windows seat gate hands the job holder and the confirmed end to admission", windows, async () => {
  const panel = new AbortController();
  const seen: unknown[] = [];
  const admission: Pick<ReviewAdmission, "launch"> = {
    launch(_request, _signal, start) {
      return Promise.resolve(start(Object.assign((pid: number | undefined, holder?: string | null) => { seen.push([pid, holder]); },
        { ended: () => { seen.push("ended"); } })));
    },
  };
  const gate = panelSeatGate(admission, "fixture", panel.signal, panel, "gemini-4-neon", () => {});
  await gate(record => { record(42, "win32job:43"); record.ended?.(); });
  assert.deepEqual(seen, [[42, "win32job:43"], "ended"]);
});

void test("Windows panel names missing owner handoff and the deferred gateway route", windows, async context => {
  const options = parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fixture-round",
    "--include", "qwen3.8"]);
  assert.ok(options !== "help");
  const seats = reviewPanelRoster.filter(seat => seat.id === "gemini-4-neon" || seat.id === "qwen3.8-gw");
  assert.equal(seats.length, 2);
  const seatContext = { repo: process.cwd(), head: "", baseRef: "", prompt: "", timeoutMs: 1, signal: context.signal,
    processGate: () => assert.fail("Unavailable API seat entered admission") };
  const profile = reviewPanelProfile({ seatIds: seats.map(seat => seat.id) });
  for (const seat of seats) {
    const result = await launchSeat(seat, seatContext, options, { direct: undefined, gateway: undefined }, profile);
    assert.deepEqual(result.outcome, { status: "unavailable", reason: seat.kind === "gateway"
      ? "Windows gateway review seats require PR 2" : "Seat credential handoff is unavailable" });
  }
});

void test("Windows Claude seats keep the machine's own login while the pool setting is off", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-login-"));
  const prior = process.env.XDG_CONFIG_HOME;
  context.after(() => {
    if (prior === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prior;
    rmSync(scratch, { recursive: true, force: true });
  });
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: join(scratch, "absent-key"),
    claude: { port: 9, caCertPath: join(scratch, "absent-ca") } };
  process.env.XDG_CONFIG_HOME = scratch;
  mkdirSync(join(scratch, "cairn"));
  writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config));
  const seats = [{ kind: "sonnet" }, { kind: "conventions" }];
  const logins = openSeatLogins(readSeatLogin(seats), seats, context.signal);
  assert.equal(logins.listens, false);
  assert.deepEqual([await logins.for(seats[0]!), await logins.for(seats[1]!)], [{}, {}]);
  await logins.release();
});

void test("Windows opens admission for a CLI panel and refuses approach before admission", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-cli-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const prompt = join(scratch, "prompt.md");
  writeFileSync(prompt, "Check the committed change.");
  const messages: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { messages.push(line); return true; });
  const openAdmission = context.mock.fn(() => Promise.reject(new Error("Admission fixture reached")));
  const output: string[] = [];
  const args = ["--prompt-file", prompt, "--request-id", "fixture-round"];
  assert.equal(await runReviewPanelCommand([...args, "--include", "codex-gpt-6.2-sol"], line => output.push(line),
    { openAdmission, artifactRoot: scratch }), 2);
  assert.equal(openAdmission.mock.callCount(), 1);
  const approach = ["--mode", "approach", ...args, "--ticket", "CAI-6182", "--round", "R1", "--include", "muse-wonder"];
  assert.equal(await runReviewPanelCommand(approach, line => output.push(line), { openAdmission, artifactRoot: scratch }), 2);
  assert.deepEqual(messages, ["cairn review-panel: Admission fixture reached\n",
    "cairn review-panel: Approach rounds are unavailable on Windows\n"]);
  assert.equal(openAdmission.mock.callCount(), 1);
  assert.deepEqual(output, []);
  assert.deepEqual(readdirSync(scratch), ["prompt.md"]);
});

void test("Windows CLI panel parsing refuses timeout beyond the job owner's two-hour ceiling", windows, () => {
  const args = ["--prompt-file", "focus.md", "--request-id", "fixture-round", "--include", "codex-gpt-6.2-sol", "--timeout-ms"];
  const allowed = parseReviewPanelOptions([...args, "7200000"]);
  assert.ok(allowed !== "help");
  assert.equal(allowed.timeoutMs, 7_200_000);
  assert.throws(() => parseReviewPanelOptions(["--prompt-file", "focus.md", "--request-id", "fixture-round",
    "--include", "qwen3.8", "--timeout-ms", "7200000"]), /--timeout-ms must be between 1 and 1200000/u);
  assert.throws(() => parseReviewPanelOptions([...args, "7200001"]), /--timeout-ms must be between 1 and 7200000/u);
});

void test("Windows calibration panel refuses before parsing round options", windows, async () => {
  await assert.rejects(runCalibrationCommand([], () => assert.fail("Calibration emitted output")), /Review calibration requires macOS or Linux/u);
  await assert.rejects(runCalibrationPanel([], "fixture", { artifactRoot: "", calibration: "fixture",
    commits: { head: "fixture", base: "fixture" } }, () => assert.fail("Calibration emitted output")), /Review calibration requires macOS or Linux/u);
});

void test("Windows activation creates and reopens temporary review admission", windows, async context => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-activate-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const directory = join(scratch, "state", "admission");
  const inputs = { directory, roots: [join(scratch, "runs")], node: () => "review-fixture" };
  const lines: string[] = [];
  assert.equal(await activateReviewAdmission([], line => lines.push(line), inputs), 0);
  assert.deepEqual(lines, ["Review admission active for node review-fixture"]);
  assert.equal(await activateReviewAdmission([], () => {}, inputs), 0);
  const admission = await ReviewAdmission.open(directory);
  try { assert.equal(admission.node, "review-fixture"); }
  finally { admission.close(); }
});
