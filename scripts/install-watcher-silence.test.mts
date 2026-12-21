import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { checkWatcherSilence } from "../ci/install-watcher-silence.mts";

const run = { id: 1, run_number: 1, head_sha: "a".repeat(40), head_branch: "main", event: "workflow_dispatch",
  display_title: "Install runs 2026-11-27", created_at: "2026-11-27T07:00:00Z", status: "queued" };
const listing = (...runs: (typeof run)[]) => JSON.stringify([{ total_count: runs.length, workflow_runs: runs }]);

void test("the watcher alert checks exactly the latest Eastern slot", async () => {
  const prior = { ...run, display_title: "Install runs 2026-11-26", created_at: "2026-11-27T04:30:00Z" };
  for (const [checkedAt, slot, response, status] of [
    ["2026-11-27T11:00:00Z", "2026-11-27", listing(run), "found"],
    ["2026-11-27T11:00:00Z", "2026-11-27", listing(prior, { ...run, id: 2, display_title: "Install runs" }), "silent"],
    ["2026-11-27T20:00:00Z", "2026-11-27", listing(), "silent"],
    ["2026-03-08T06:59:00Z", "2026-03-07", listing(), "silent"], ["2026-03-08T07:00:00Z", "2026-03-08", listing(), "silent"],
    ["2026-11-01T06:59:00Z", "2026-10-31", listing(), "silent"], ["2026-11-01T07:00:00Z", "2026-11-01", listing(), "silent"],
    ["2026-11-27T11:00:00Z", "2026-11-27", "", "unreadable"],
    ["2026-11-27T11:00:00Z", "2026-11-27", listing({ ...run, created_at: "invalid" }), "unreadable"],
  ] as const) {
    const sent: string[] = [], queries: string[][] = [];
    const outcome = await checkWatcherSilence(args => { queries.push(args); return Promise.resolve(response); },
      alert => { sent.push(alert.message); return Promise.resolve(true); }, () => Date.parse(checkedAt));
    assert.deepEqual(queries, [["api", "--paginate", "--slurp", `repos/trig-point/cairn-install-ops/actions/workflows/install-runs.yml/runs?branch=main&event=workflow_dispatch&per_page=100&created=%3E%3D${slot}`]]);
    assert.deepEqual([outcome, sent], [status, status === "found" ? [] : [status === "silent" ? `No Install run for ${slot}` : "Could not read the Install run list"]], checkedAt);
  }
  await assert.rejects(checkWatcherSilence(() => Promise.resolve(listing()), () => Promise.resolve(false), () => Date.parse(run.created_at)), /INSTALL_WATCH_SILENCE_ALERT_NOT_SENT/u);
});

void test("the scheduled watcher silence check always runs on ubuntu-latest", async () => {
  const workflow = parse(await readFile(new URL("../.github/workflows/install-watcher-silence.yml", import.meta.url), "utf8")) as
    { on: unknown; jobs: { check: Record<string, unknown> & { steps: { run?: string }[] } } };
  const { check } = workflow.jobs;
  assert.deepEqual([workflow.on, Object.keys(workflow.jobs), check["runs-on"], check.if, check.needs, check.steps.at(-1)?.run],
    [{ schedule: [{ cron: "0 6 * * *", timezone: "America/New_York" }], workflow_dispatch: null }, ["check"], "ubuntu-latest", undefined, undefined, "node ci/install-watcher-silence.mts"]);
});
