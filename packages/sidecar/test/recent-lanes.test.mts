import { reopenAgentName } from "@cairn/connector";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isValidAgentName, RECENT_LANES_PATH, recentClosedLanesResponseSchema } from "@cairn/contract";
import { readRecentLaneHistory, selectRecentClosedLanes, type ClosedLaneCandidate } from "../src/recent-lanes.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

const sid = (suffix: number) => `10000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const reportingFeed = (inventories: Record<string, "stale" | undefined | object>, roster: unknown[] = [{ nodeId: "box-a", message: { sessionId: sid(52) } }]) => ({
  availability: () => new Map(Object.keys(inventories).map((node) => [node, inventories[node] !== undefined])),
  unavailableValue: () => undefined,
  liveFleetInventory: (node: string) => inventories[node],
  getRoster: () => roster,
}) as unknown as Parameters<typeof readRecentLaneHistory>[1];

void test("selectRecentClosedLanes filters live rows, sanitizes fields, deduplicates, sorts newest-first, and caps at ten", () => {
  const candidates: ClosedLaneCandidate[] = [
    { name: "still-live", machine: "box-a", kind: "claude", phase: "live", sessionId: sid(1), order: 1 },
    { name: "resumed-live", machine: "box-a", kind: "claude", phase: "done", endedAt: "2026-12-09T10:00:00Z", sessionId: sid(2), order: 2 },
    { name: "live-with-stale-end", machine: "box-a", kind: "codex", phase: "live", endedAt: "2026-12-09T14:00:00Z", sessionId: sid(5), order: 3 },
    { name: "muse-lane", machine: "box-a", kind: "muse", phase: "done", workingDirectory: "/work/m", endedAt: "2026-12-09T12:00:00Z", sessionId: sid(3), model: "unknown", effort: "unknown", order: 4 },
    { name: "older-copy", machine: "workstation", kind: "gemini", phase: "done", workingDirectory: "/work/old", endedAt: "2026-12-09T09:00:00Z", sessionId: sid(4), order: 5 },
    { name: "newer-copy", machine: "workstation", kind: "agy", phase: "done", workingDirectory: "/work/new", endedAt: "2026-12-09T13:00:00Z", sessionId: sid(4), model: "gemini-2.5", effort: "ultra", order: 6 },
    ...Array.from({ length: 12 }, (_, index) => ({
      name: `lane-${index}`, machine: "box-a", kind: "codex", phase: "done",
      workingDirectory: `/work/${index}`, endedAt: `2026-12-09T08:${String(index).padStart(2, "0")}:00Z`,
      sessionId: sid(10 + index), model: "gpt-6", effort: "high", order: 10 + index,
    })),
  ];
  const rows = selectRecentClosedLanes(candidates, new Set([sid(2)]), new Set(["box-a", "workstation"]));
  assert.equal(rows.length, 10);
  assert.deepEqual(rows[0], {
    name: "newer-copy", machine: "workstation", kind: "gemini", endedAt: "2026-12-09T13:00:00.000Z",
    workingDirectory: "/work/new", sessionId: sid(4), model: "gemini-2.5", effort: null,
  });
  assert.deepEqual(rows[1], {
    name: "muse-lane", machine: "box-a", kind: "muse", endedAt: "2026-12-09T12:00:00.000Z",
    workingDirectory: "/work/m", sessionId: sid(3), model: null, effort: null,
  });
  assert.equal(rows.some((row) => row.name === "still-live" || row.name === "resumed-live" || row.name === "live-with-stale-end" || row.name === "older-copy"), false);
});

void test("readRecentClosedLanes withholds candidates for machines without a complete fresh roster while keeping fresh machines", () => {
  const candidates: ClosedLaneCandidate[] = [
    { name: "fresh-closed", machine: "box-a", kind: "claude", phase: "done", endedAt: "2026-12-09T12:00:00Z", sessionId: sid(51), order: 1 },
    { name: "fresh-running", machine: "box-a", kind: "claude", phase: "done", endedAt: "2026-12-09T13:00:00Z", sessionId: sid(52), order: 2 },
    { name: "down-lane", machine: "box-b", kind: "codex", phase: "done", endedAt: "2026-12-09T14:00:00Z", sessionId: sid(53), order: 3 },
    { name: "stale-lane", machine: "box-c", kind: "gemini", phase: "done", endedAt: "2026-12-09T15:00:00Z", sessionId: sid(54), order: 4 },
  ];
  const { lanes: withheld } = readRecentLaneHistory(candidates, reportingFeed({ "box-a": {}, "box-b": undefined, "box-c": "stale" }));
  assert.deepEqual(withheld.map((lane) => lane.name), ["fresh-closed"]);
  const { lanes: recovered } = readRecentLaneHistory(candidates, reportingFeed({ "box-a": {}, "box-b": {}, "box-c": "stale" }));
  assert.deepEqual(recovered.map((lane) => lane.name), ["down-lane", "fresh-closed"]);
});

void test("a closed lane on a reporting machine still shows in Recently closed", () => {
  const candidates: ClosedLaneCandidate[] = [
    { name: "done-lane", machine: "box-a", kind: "claude", phase: "done", endedAt: "2026-12-09T12:00:00Z", sessionId: sid(61), order: 1 },
  ];
  assert.deepEqual(readRecentLaneHistory(candidates, reportingFeed({ "box-a": {} })).lanes.map((lane) => lane.name), ["done-lane"]);
});

void test("LaneReservations.closedLaneCandidates reads persisted closed attempts and excludes failed or active rows", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-recent-read-"));
  const dbPath = join(dir, "lane-attempts.sqlite");
  const seed = new DatabaseSync(dbPath);
  seed.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
  const insert = seed.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
  const base = (requestId: string, name: string, kind: string) => ({
    request: { requestId, nodeId: "box-a", name, kind }, principal: "p", digest: "d", id: `id-${requestId}`,
  });
  insert.run("req-closed", JSON.stringify({
    ...base("req-closed", "closed-lane", "gemini"), phase: "done", workingDirectory: "/work/app",
    endedAt: "2026-12-09T12:00:00.000Z", createdAt: "2026-12-09T11:00:00.000Z", replyFields: { name: "closed-lane", model: "gemini-4-neon", effort: "high", parentAgentId: null },
    live: { occurrenceId: "occ-1", sessionId: sid(41), confirmed: true },
  }));
  insert.run("req-failed", JSON.stringify({
    ...base("req-failed", "failed-lane", "claude"), phase: "done", failure: { kind: "exited", reason: "boom" },
    live: { occurrenceId: "occ-2", sessionId: sid(42), confirmed: true },
  }));
  insert.run("req-live", JSON.stringify({
    ...base("req-live", "running-lane", "codex"), phase: "live", endedAt: "2026-12-09T13:00:00.000Z",
    live: { occurrenceId: "occ-3", sessionId: sid(43), confirmed: true },
  }));
  seed.close();
  const pool = LaneReservations.open(dbPath, undefined, () => ({ nodes: {} }));
  let closed = false;
  context.after(async () => { if (!closed) pool.close(); await rm(dir, { recursive: true, force: true }); });
  const candidates = pool.closedLaneCandidates();
  assert.equal(candidates.find((candidate) => candidate.name === "closed-lane")?.startedAt, "2026-12-09T11:00:00.000Z");
  assert.equal(candidates.find((candidate) => candidate.name === "running-lane")?.occurrenceId, "occ-3");
  const rows = selectRecentClosedLanes(candidates, new Set(), new Set(["box-a"]));
  assert.deepEqual(rows, [{
    name: "closed-lane", machine: "box-a", kind: "gemini", endedAt: "2026-12-09T12:00:00.000Z",
    workingDirectory: "/work/app", sessionId: sid(41), model: "gemini-4-neon", effort: "high",
  }]);
  closed = true;
  pool.close();
  assert.deepEqual(pool.closedLaneCandidates(), []);
});

void test("recent lanes HTTP route enforces operator auth, refuses POST, and caps rows at ten", async (context) => {
  const sample = Array.from({ length: 12 }, (_, index) => ({
    name: `closed-${index}`, machine: "box-a", kind: "claude" as const, endedAt: "2026-12-09T12:00:00.000Z",
    workingDirectory: "/work/a", sessionId: sid(30 + index), model: "opus", effort: "medium" as const,
  }));
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { readRecentLanes: () => ({ lanes: sample, folders: { "box-a": ["/work/a"] } }) });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${RECENT_LANES_PATH}`;
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` } })).status, 405);
  const ok = await fetch(url, { headers: { authorization: `Bearer ${VALID_TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const parsed = recentClosedLanesResponseSchema.parse(await ok.json());
  assert.equal(parsed.lanes.length, 10);
  assert.equal(parsed.lanes[0]?.name, "closed-0");
  assert.deepEqual(parsed.folders, { "box-a": ["/work/a"] });
});

void test("recent folders rank starts per machine before the fleet-wide lane cap", () => {
  const closed = (machine: string, workingDirectory: string, endedAt: string, startedAt?: string) =>
    ({ name: workingDirectory, machine, workingDirectory, endedAt, startedAt, kind: "codex", phase: "done", order: 0 });
  const candidates = [
    ...Array.from({ length: 11 }, (_, index) => closed("box-b", "/other/" + String(index), "2026-12-24T00:00:00Z")),
    closed("box-a", "/old", "2026-12-23T00:00:00Z", "2026-12-20T00:00:00Z"),
    closed("box-a", "/new", "2026-12-22T00:00:00Z"),
    closed("box-a", "/new", "2026-12-21T00:00:00Z"),
    closed("box-a", "C:/Work/Folder/", "2026-12-19T00:00:00Z"),
    closed("box-a", "c:\\work\\folder", "2026-12-18T00:00:00Z"),
    { ...closed("box-a", "/starting", "", "2026-12-17T00:00:00Z"), phase: "held" },
    { ...closed("box-a", "/running", "", "2026-12-23T00:00:00Z"), phase: "live", occurrenceId: "occ-live" },
  ];
  const result = readRecentLaneHistory(candidates, reportingFeed({ "box-a": {}, "box-b": {} }, [
    { nodeId: "box-a", message: { occurrenceId: "occ-live", sessionId: sid(52), cwd: "/live-directory" } },
  ]));
  assert.deepEqual(result.folders?.["box-a"], ["/running", "/new", "/old", "C:/Work/Folder/", "/starting"]);
  assert.equal(result.folders?.["box-b"]?.length, 5);
  assert.equal(result.lanes.every((lane) => lane.machine === "box-b"), true);
});

void test("the page's list shows one conversation once, as its attempt row with the newer end", () => {
  const conversation = { machine: "box-a", kind: "claude", phase: "done", sessionId: sid(1) };
  const rows = selectRecentClosedLanes([
    { ...conversation, name: "as-started", order: 1, endedAt: "2026-12-09T10:00:00Z", model: "opus" },
    { ...conversation, name: "as-seen", order: 0, endedAt: "2026-12-09T11:00:00Z", seen: true },
  ], new Set(), new Set(["box-a"]));
  assert.deepEqual(rows.map(row => [row.name, row.model, row.endedAt]), [["as-started", "opus", "2026-12-09T11:00:00.000Z"]]);
});

void test("recently closed gives an unnamed conversation a valid name for the start form", () => {
  const sessionId = "abcdef00-0000-4000-8000-000000000001";
  const name = "unnamed agent (terminal-one)";
  const [row] = selectRecentClosedLanes([
    { machine: "box-a", name, kind: "claude", phase: "done", order: 0,
      sessionId: sessionId.toUpperCase(), workingDirectory: "/work/one", seen: true },
  ], new Set(), new Set(["box-a"]));
  assert.ok(row);
  assert.equal(isValidAgentName(row.name), true);
  assert.equal(row.name, reopenAgentName({ name, machine: "box-a", sessionId }));
});
