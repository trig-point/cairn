import assert from "node:assert/strict";
import { test } from "node:test";
import * as silence from "../ci/install-watcher-silence.mts";
import { BACKUP_GITHUB_HTTPS_ORIGIN } from "../packages/contract/src/config.ts";

const run = { id: 1, run_number: 1, head_sha: "a".repeat(40), head_branch: "main", event: "workflow_dispatch",
  display_title: "Install runs 2026-11-27", created_at: "2026-11-27T07:00:00Z" };
const runPath = "repos/trig-point/cairn-install-ops/actions/runs/1";
const passed = JSON.stringify({ status: "completed", conclusion: "success" });
const listing = (...runs: (typeof run)[]) => JSON.stringify([{ total_count: runs.length, workflow_runs: runs }]);

void test("the watcher alert checks exactly the latest Eastern slot", async () => {
  const prior = { ...run, display_title: "Install runs 2026-11-26", created_at: "2026-11-27T04:30:00Z" };
  for (const [checkedAt, slot, response, status] of [
    ["2026-11-27T11:00:00Z", "2026-11-27", listing(run), "passed"],
    ["2026-11-27T11:00:00Z", "2026-11-27", listing(prior, { ...run, id: 2, display_title: "Install runs" }), "silent"],
    ["2026-11-27T20:00:00Z", "2026-11-27", listing(), "silent"],
    ["2026-03-08T06:59:00Z", "2026-03-07", listing(), "silent"], ["2026-03-08T07:00:00Z", "2026-03-08", listing(), "silent"],
    ["2026-11-01T06:59:00Z", "2026-10-31", listing(), "silent"], ["2026-11-01T07:00:00Z", "2026-11-01", listing(), "silent"],
    ["2026-11-27T11:00:00Z", "2026-11-27", "", "unreadable"],
    ["2026-11-27T11:00:00Z", "2026-11-27", listing({ ...run, created_at: "invalid" }), "unreadable"],
  ] as const) {
    const sent: string[] = [], queries: string[][] = [];
    const outcome = await silence.checkWatcherSilence(args => { queries.push(args); return Promise.resolve(args.at(-1) === runPath ? passed : response); },
      alert => { sent.push(alert.message); return Promise.resolve(true); }, () => Date.parse(checkedAt));
    assert.deepEqual(queries, [["api", "--paginate", "--slurp", `repos/trig-point/cairn-install-ops/actions/workflows/install-runs.yml/runs?branch=main&event=workflow_dispatch&per_page=100&created=%3E%3D${slot}`],
      ...status === "passed" ? [["api", runPath]] : []]);
    assert.deepEqual([outcome, sent], [status, status === "passed" ? [] : [status === "silent" ? `No Install run for ${slot}` : "Could not read the Install run list"]], checkedAt);
  }
  await assert.rejects(silence.checkWatcherSilence(() => Promise.resolve(listing()), () => Promise.resolve(false), () => Date.parse(run.created_at)), /INSTALL_WATCH_SILENCE_ALERT_NOT_SENT/u);
});

void test("the watcher alert reports how the night's run ended and exits red after any message", async () => {
  const link = `${BACKUP_GITHUB_HTTPS_ORIGIN}/trig-point/cairn-install-ops/actions/`;
  const runLink = `${link}runs/1`, listLink = `${link}workflows/install-runs.yml`;
  const named = "Install run for 2026-11-27";
  const ended = (status: string, conclusion: string | null) => JSON.stringify({ status, conclusion });
  for (const [name, list, ending, accepted, message, click, exitCode] of [
    ["passed", listing(run), passed, true, undefined, undefined, 0],
    ["failed", listing(run), ended("completed", "failure"), true, `${named} failed`, runLink, 1],
    ["cancelled", listing(run), ended("completed", "cancelled"), true, `${named} was cancelled`, runLink, 1],
    ["timed out", listing(run), ended("completed", "timed_out"), true, `${named} timed out`, runLink, 1],
    ["unknown conclusion", listing(run), ended("completed", "startup_failure"), true, `${named} ended as startup_failure`, runLink, 1],
    ["still going", listing(run), ended("in_progress", null), true, `${named} is not finished`, runLink, 1],
    ["unknown status", listing(run), ended("paused", null), true, `${named} is not finished`, runLink, 1],
    ["unreadable run", listing(run), ended("completed", null), true, "Could not read the Install run for 2026-11-27", runLink, 1],
    ["missing", listing(), passed, true, "No Install run for 2026-11-27", listLink, 1],
    ["unreadable list", "", passed, true, "Could not read the Install run list", listLink, 1],
    ["message not sent", listing(run), ended("completed", "failure"), false, `${named} failed`, runLink, 1],
  ] as const) {
    const sent: unknown[] = [];
    const check = () => silence.checkWatcherSilence(args => Promise.resolve(args.at(-1) === runPath ? ending : list),
      alert => { sent.push([alert.message, alert.click]); return Promise.resolve(accepted); }, () => Date.parse("2026-11-27T11:00:00Z"));
    if (accepted) await check();
    else await assert.rejects(check(), /INSTALL_WATCH_SILENCE_ALERT_NOT_SENT/u, name);
    assert.deepEqual(sent, message ? [[message, click]] : [], name);
    assert.equal(await silence.silenceExitCode(check), exitCode, name);
  }
});

void test("a given date replaces the night the watcher alert reads from the clock", async () => {
  const sent: string[] = [];
  const check = (date: string) => silence.checkWatcherSilence(() => Promise.resolve(listing()), alert => { sent.push(alert.message); return Promise.resolve(true); },
    () => Date.parse("2026-11-27T11:00:00Z"), date);
  await check("2026-11-20");
  await check("");
  await assert.rejects(check("yesterday"), /INSTALL_WATCH_SILENCE_DATE_INVALID/u);
  assert.deepEqual(sent, ["No Install run for 2026-11-20", "No Install run for 2026-11-27"]);
});
