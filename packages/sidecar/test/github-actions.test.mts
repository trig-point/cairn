import { strict as assert } from "node:assert";
import test from "node:test";
import { SecretValue } from "@cairn/contract/config";
import { GitHubActionsActivity } from "../src/github-actions.ts";

const nodes = ["host", "member"];
const runner = { id: 11, status: "online", busy: true, labels: [{ name: "self-hosted" }] };
const job = { id: 31, status: "in_progress", runner_id: 11, labels: ["self-hosted"] };
const emptyRunners = { registered: 0, online: 0, busy: 0 };
const emptyJobs = { queued: 0, running: 0 };
const emptyFleetJobs = { ...emptyJobs, unassignedQueued: 0 };
const page = (key: string, rows: unknown[] = [], total = rows.length) => ({ total_count: total, [key]: rows });

function fixture(runners: unknown[] = [], jobs: unknown[] = [], runnerToNode: Record<string, string | null> = {},
  responses: Record<string, () => Response> = {}) {
  const requests: string[] = [];
  const sightings: string[] = [];
  let now = 100;
  const respond = (url: string) => {
    const route = url.split("/actions/")[1]!;
    requests.push(route);
    if (responses[route]) return responses[route]();
    if (route.startsWith("runners?")) return Response.json(page("runners", runners));
    if (route.startsWith("runs?status=in_progress") && jobs.length) return Response.json(page("workflow_runs", [{ id: 21 }]));
    if (route.startsWith("runs?")) return Response.json(page("workflow_runs"));
    assert.match(route, /^runs\/21\/jobs\?/u);
    return Response.json(page("jobs", jobs));
  };
  const activity = new GitHubActionsActivity(
    { repository: "example/project", token: new SecretValue("fixture"), runnerToNode },
    (url) => Promise.resolve(respond(url)),
    () => now,
    (repository) => sightings.push(repository),
  );
  return { activity, requests, sightings, advance: (elapsed: number) => { now += elapsed; } };
}

void test("attributes an assigned Actions job and runner to the configured node", async () => {
  const { activity } = fixture([runner], [job], { "11": "member" });
  await activity.refresh();
  const report = activity.read(nodes);
  assert.deepEqual(report.nodes.member?.runners.value, { registered: 1, online: 1, busy: 1 });
  assert.deepEqual(report.nodes.member?.jobs.value, { queued: 0, running: 1 });
  assert.deepEqual(report.nodes.host?.jobs.value, emptyJobs);
  assert.deepEqual(activity.read(["host"]).nodes.host?.jobs.value, emptyJobs);
});

void test("keeps cloud and explicitly external Actions jobs at fleet level", async () => {
  const labels = ["ubicloud-standard-4"];
  const { activity } = fixture([{ ...runner, labels: [{ name: labels[0] }] }], [
    { ...job, labels }, { ...job, labels, id: 32, status: "queued", runner_id: null },
    { ...job, id: 33, runner_id: 12 },
    { ...job, id: 34, status: "queued", runner_id: null },
  ], { "11": "host", "12": null });
  await activity.refresh();
  const report = activity.read(nodes);
  assert.deepEqual(report.nodes.host?.jobs.value, emptyJobs);
  assert.deepEqual(report.nodes.host?.runners.value, emptyRunners);
  assert.deepEqual(report.fleet.jobs.value, { queued: 1, running: 2, unassignedQueued: 1 });
});

void test("classifies GitHub-hosted ubuntu, windows, and macos labels as fleet-level cloud runners", async () => {
  const hostedLabels = ["ubuntu-latest", "windows-latest", "macos-latest"];
  const runners = hostedLabels.map((label, index) => ({ ...runner, id: 50 + index, labels: [{ name: label }] }));
  const jobs = hostedLabels.map((label, index) => ({ ...job, id: 60 + index, runner_id: 50 + index, labels: [label] }));
  const { activity } = fixture(runners, jobs, {});
  await activity.refresh();
  const report = activity.read(nodes);
  assert.deepEqual(report.nodes.host?.runners, { value: emptyRunners, reason: null });
  assert.deepEqual(report.nodes.host?.jobs, { value: emptyJobs, reason: null });
  assert.deepEqual(report.fleet.jobs, { value: { queued: 0, running: 3, unassignedQueued: 0 }, reason: null });
});

void test("reports known zero only after a complete empty Actions read and expires it", async () => {
  const { activity, advance } = fixture();
  assert.deepEqual(activity.read(nodes).fleet.jobs, { value: null, reason: "pending" });
  await activity.refresh();
  const report = activity.read(nodes);
  assert.deepEqual(report.nodes.host?.runners, { value: emptyRunners, reason: null });
  assert.deepEqual(report.nodes.host?.jobs, { value: emptyJobs, reason: null });
  assert.deepEqual(report.fleet.jobs, { value: emptyFleetJobs, reason: null });
  advance(report.fleet.freshnessMs);
  assert.deepEqual(activity.read(nodes).fleet.jobs, { value: null, reason: "expired" });
  await activity.refresh();
  assert.deepEqual(activity.read(nodes).fleet.jobs, { value: emptyFleetJobs, reason: null });
});

void test("rejects partial runner and job inventories independently", async () => {
  const responses = {
    "runners?per_page=100&page=1": () => Response.json(page("runners", [runner], 2)),
    "runners?per_page=100&page=2": () => Response.json(page("runners", [], 2)),
  };
  const partial = { value: null, reason: "incomplete-inventory" };
  const { activity, requests } = fixture([runner], [job], { "11": "host" }, responses);
  await activity.refresh();
  assert.deepEqual(activity.read(nodes).nodes.host?.runners, partial);
  assert.equal(activity.read(nodes).nodes.host?.jobs.value?.running, 1);
  assert.deepEqual(requests.filter((route) => route.startsWith("runners?")), Object.keys(responses));
  const jobs = fixture([runner], [job], { "11": "host" }, {
    "runs/21/jobs?filter=latest&per_page=100&page=1": () => Response.json(page("jobs", [job], 2)),
    "runs/21/jobs?filter=latest&per_page=100&page=2": () => Response.json(page("jobs", [job], 2)),
  }).activity;
  await jobs.refresh();
  assert.deepEqual(jobs.read(nodes).nodes.member?.jobs, partial);
  assert.equal(jobs.read(nodes).nodes.host?.runners.value?.registered, 1);

  const runnerPages = Object.fromEntries(Array.from({ length: 9 }, (_unused, index) => [
    `runners?per_page=100&page=${index + 1}`,
    () => Response.json(page("runners", [{ ...runner, id: index + 11 }], 9)),
  ]));
  const bounded = fixture([], [job], { "11": "host" }, runnerPages);
  await bounded.activity.refresh();
  assert.deepEqual(bounded.activity.read(nodes).nodes.host?.runners, partial);
  assert.equal(bounded.activity.read(nodes).nodes.host?.jobs.value?.running, 1);
  assert.equal(bounded.requests.filter((route) => route.startsWith("runners?")).length, 8);
});

void test("reports unknown for an Actions runner ID absent from the node map", async () => {
  const { activity } = fixture([runner], [job]);
  await activity.refresh();
  const { host } = activity.read(nodes).nodes;
  assert.deepEqual(host?.runners, { value: null, reason: "unmapped-runner" });
  assert.deepEqual(host?.jobs, { value: null, reason: "unmapped-runner" });
});

void test("defers the next Actions read until GitHub Retry-After elapses", async () => {
  for (const retryAfter of ["240", "Sat, 21 Nov 2026 11:04:00 GMT"]) {
    const headers = { "retry-after": retryAfter, date: "Sat, 21 Nov 2026 11:00:00 GMT" };
    const { activity, requests, advance } = fixture([], [], {}, {
      "runners?per_page=100&page=1": () => new Response(null, { status: 429, headers }),
    });
    await activity.refresh();
    advance(239_999);
    await activity.refresh();
    assert.equal(requests.length, 1);
    assert.equal(activity.read(nodes).fleet.observedAt, null);
    assert.equal(activity.read(nodes).fleet.jobs.reason, "rate-limited");
    advance(1);
    await activity.refresh();
    assert.equal(requests.length, 2);
  }
});

void test("a successful Actions read records a sighting of the configured repository and a refused one records none", async () => {
  const read = fixture();
  await read.activity.refresh();
  assert.deepEqual(read.sightings, ["example/project"]);
  const refused = () => new Response(null, { status: 401 });
  const failed = fixture([], [], {}, {
    "runners?per_page=100&page=1": refused,
    "runs?status=requested&per_page=100&page=1": refused,
  });
  await failed.activity.refresh();
  assert.deepEqual(failed.sightings, []);
});

void test("Actions records a sighting at most once an hour", async () => {
  const { activity, sightings, advance } = fixture();
  await activity.refresh();
  advance(3_599_999);
  await activity.refresh();
  assert.equal(sightings.length, 1);
  advance(1);
  await activity.refresh();
  assert.equal(sightings.length, 2);
});
