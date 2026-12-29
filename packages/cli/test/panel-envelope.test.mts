import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { panelRunInput } from "@cairn/contract/review-history-tools";
import { classifyCompletedReview, defaultReviewPanelSeats, pausedSeatIds, reviewPanelRoster } from "@cairn/critic-harness";
import { buildPanelEnvelope, countCompleteReviews, recordedReviewCount, type PanelEnvelope, writeSeatSidecar, type PanelSeatResult } from "../src/review-panel/panel-envelope.ts";
import { adaptReviewEnvelope } from "../src/review-panel/review-adapter.ts";
import { readReviewRunManifest } from "../src/review-panel/run-state.ts";
import { posix, storedRunFixture } from "./support/review-panel-fixtures.mts";

void test("the full roster adds the new gateway models and keeps Ember opt-in", () => {
  const models = ["deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "minimax-m3.1-flash"];
  for (const model of models) {
    const seat = reviewPanelRoster.find(candidate => candidate.model === model);
    assert.equal(seat?.id, `${model}-gw`);
    assert.equal(seat.kind, "gateway");
    assert.ok(defaultReviewPanelSeats.includes(seat));
  }
  assert.ok(defaultReviewPanelSeats.some(seat => seat.id === "glm-gw"));
  assert.ok(reviewPanelRoster.some(seat => seat.id === "ember1-gw"));
  assert.ok(!defaultReviewPanelSeats.some(seat => seat.id === "ember1-gw"));
});

void test("every gateway reviewer may use 131,072 tokens for thinking and answer", () => {
  const limits = reviewPanelRoster.flatMap(seat => seat.kind === "gateway" ? [[seat.id, seat.tokens]] : []);
  assert.deepEqual(limits, ["glm-gw", "deepseek-v4.1-flash-1214-gw", "kimi-k3.1-pro-gw", "minimax-m3.1-flash-gw", "ember1-gw", "qwen3.8-gw"]
    .map(id => [id, 131_072]));
});

void test("DeepSeek reviews at temperature 1, where its thinking does not run in circles", () => {
  const deepseek = reviewPanelRoster.find(seat => seat.id === "deepseek-v4.1-flash-1214-gw");
  assert.equal(deepseek?.kind === "gateway" && deepseek.temperature, 1);
});

void test("matches the v10 envelope and sidecar for an unavailable seat", (context) => {
  const fixtureUrl = new URL("../../readiness/test/fixtures/review-envelope-v10.json", import.meta.url);
  const fixture: unknown = JSON.parse(readFileSync(fixtureUrl, "utf8"));
  const timing = { startedAt: "2026-08-28T18:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: false } as const;
  const seats: readonly PanelSeatResult[] = [{
    seat: { id: "codex-exec-review", displayName: "Codex exec review (gpt-5.6-sol)", model: "gpt-5.6-sol", metered: false, transport: "cli" },
    outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null },
    ...timing,
  }, {
    seat: { id: "glm", displayName: "GLM-5.2", model: "z-ai/glm-5.2", metered: true, transport: "agentic-harness" },
    outcome: { status: "unavailable", reason: "provider transport unavailable" },
    ...timing,
  }];
  const input = {
    targetBranch: "main", baseRef: "refs/remotes/origin/main",
    snapshot: { headSha: "0123456789abcdef0123456789abcdef01234567", treeClean: true },
    selectedSeatIds: ["codex-exec-review", "glm"], expectedSeats: 2,
    billing: { detected: "personal", requested: "personal", overridden: true, useGateway: false, chargedPools: ["codex-cap", "dollars"], warnings: [] },
  } as const;
  const envelope = buildPanelEnvelope(seats, input);
  assert.deepEqual(JSON.parse(JSON.stringify(envelope)), { ...(fixture as object), verdictSeatCount: 1 });

  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-sidecar-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const unavailable = seats[1];
  assert.ok(unavailable);
  writeSeatSidecar(scratch, unavailable);
  assert.deepEqual(JSON.parse(readFileSync(join(scratch, "glm.json"), "utf8")), envelope.seats[1]);

  const reviewed = seats[0];
  assert.ok(reviewed);
  for (const [text, verdict] of [["VERDICT: HOLD", "HOLD"], ["VERDICT: SHIP\nVERDICT: HOLD", null], ["", null]] as const) {
    const tied = buildPanelEnvelope([
      { ...reviewed, seat: { ...reviewed.seat, transport: "agentic-harness" }, outcome: { status: "reviewed", text, usage: null } },
      unavailable,
    ], input);
    assert.equal(tied.panelStatus, "failed");
    assert.equal(tied.seats[0]?.outcome.verdict, verdict);
  }
});

void test("fails an all-CLI panel without a reviewed majority", () => {
  const selectedSeatIds = ["codex-gpt-6.2-sol", "sonnet", "conventions"];
  const input = {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
    selectedSeatIds, expectedSeats: selectedSeatIds.length,
    billing: { detected: "personal", requested: "personal", overridden: false, useGateway: false, chargedPools: ["codex-cap", "claude-cap"], warnings: [] },
  } as const;
  for (const [reviewCount, expected] of [[0, "failed"], [1, "failed"], [2, "passed"]] as const) {
    const seats = selectedSeatIds.map((id, index): PanelSeatResult => ({
      seat: { id, displayName: id, model: id, metered: false, transport: "cli" },
      startedAt: "2026-08-28T18:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: false,
      outcome: index < reviewCount
        ? { status: "reviewed", text: "VERDICT: SHIP", usage: null }
        : { status: "unavailable", reason: "CLI unavailable" },
    }));
    assert.equal(buildPanelEnvelope(seats, input).panelStatus, expected, `${reviewCount} seats reviewed`);
  }
});

void test("the roster keeps Neon, defaults to it only when it is not paused, and drops Carbon and Ergo", () => {
  assert.equal(defaultReviewPanelSeats.some(seat => seat.id === "gemini-4-neon"), !pausedSeatIds.includes("gemini-4-neon"));
  const neon = reviewPanelRoster.find(seat => seat.id === "gemini-4-neon");
  assert.deepEqual(neon, {
    id: "gemini-4-neon", callerId: "gemini-4-neon", displayName: "Gemini 4 Neon",
    kind: "direct", provider: "gemini", model: "gemini-4-neon", effort: "xhigh", tokens: 65_536,
    transport: "agentic-harness", metered: true, pool: "dollars",
  });
  assert.ok(reviewPanelRoster.every(seat => seat.id !== "gemini-4-carbon"));
  assert.ok(reviewPanelRoster.every(seat => seat.id !== "ergo-1.0-gw"));
});

void test("an observer seat cannot give the panel a reviewed majority", () => {
  const selectedSeatIds = ["codex-gpt-6.2-sol", "sonnet", "qwen3.8-gw"];
  const input = {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
    selectedSeatIds, expectedSeats: selectedSeatIds.length,
    billing: { detected: "personal", requested: "work", overridden: false, useGateway: true,
      chargedPools: ["codex-cap", "claude-cap", "gateway-budget"], warnings: [] },
  } as const;
  const seats = selectedSeatIds.map((id, index): PanelSeatResult => ({
    seat: { id, displayName: id, model: id, metered: index === 2, transport: index === 2 ? "agentic-harness" : "cli",
      ...(index === 2 ? { voteWeight: 0 } : {}) },
    startedAt: "2026-08-28T18:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: false,
    outcome: index === 1
      ? { status: "unavailable", reason: "CLI unavailable" }
      : { status: "reviewed", text: "VERDICT: SHIP", usage: null },
  }));
  const envelope = buildPanelEnvelope(seats, input);
  assert.equal(envelope.panelStatus, "failed");
  assert.equal(envelope.seats[2]?.outcome.status, "reviewed");
  assert.deepEqual(envelope.seats.map(seat => seat.voteWeight), [undefined, undefined, 0]);
});

void test("Terra neither passes a round without Sol nor raises what a round without Terra needs", () => {
  const selectedSeatIds = ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra", "sonnet", "conventions"];
  const input = {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
    selectedSeatIds, expectedSeats: selectedSeatIds.length,
    billing: { detected: "personal", requested: "personal", overridden: false, useGateway: false, chargedPools: ["codex-cap", "claude-cap"], warnings: [] },
  } as const;
  const status = (...reviewed: string[]) => buildPanelEnvelope(selectedSeatIds.map((id): PanelSeatResult => ({
    seat: reviewPanelRoster.find(seat => seat.id === id)!,
    startedAt: "2026-08-28T18:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: false,
    outcome: reviewed.includes(id) ? { status: "reviewed", text: "VERDICT: SHIP", usage: null } : { status: "unavailable", reason: "CLI unavailable" },
  })), input).panelStatus;
  assert.equal(status("codex-gpt-6.1-terra", "sonnet"), "failed");
  assert.equal(status("codex-gpt-6.2-sol", "sonnet"), "passed");
});

void test("a round passes only when more than half of the voting seats gave a verdict", () => {
  const ship = "VERDICT: SHIP";
  const hold = "VERDICT: HOLD";
  const silent = "I read the whole change and have some thoughts about it, but no conclusion.";
  const rows = [
    { name: "no seat gave a verdict", voting: [silent, silent, silent], status: "failed", verdicts: 0 },
    { name: "exactly half gave a verdict", voting: [ship, hold, silent, silent], status: "failed", verdicts: 2 },
    { name: "one verdict, one silent seat, one absent seat", voting: [ship, silent, null], status: "failed", verdicts: 1 },
    { name: "just over half gave a verdict", voting: [ship, hold, silent], status: "passed", verdicts: 2 },
    { name: "only a seat without a vote gave a verdict", voting: [silent, silent], observer: ship, status: "failed", verdicts: 0 },
    { name: "one verdict and one absent seat", voting: [ship, null], status: "failed", verdicts: 1 },
    { name: "enough verdicts beside a silent seat without a vote", voting: [ship, hold, silent], observer: silent, status: "passed", verdicts: 2 },
  ] as const;
  for (const row of rows) {
    const texts: readonly (string | null)[] = "observer" in row ? [...row.voting, row.observer] : row.voting;
    const seats = texts.map((text, index): PanelSeatResult => ({
      seat: { id: `seat-${index}`, displayName: "Seat", model: "model", metered: false, transport: "cli",
        ...(index >= row.voting.length && { voteWeight: 0 as const }) },
      startedAt: "2026-08-28T18:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: false,
      outcome: text === null ? { status: "unavailable", reason: "CLI unavailable" } : { status: "reviewed", text, usage: null },
    }));
    const envelope = buildPanelEnvelope(seats, {
      targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
      selectedSeatIds: seats.map(({ seat }) => seat.id), expectedSeats: seats.length,
      billing: { detected: "personal", requested: "personal", overridden: false, useGateway: false, chargedPools: [], warnings: [] },
    });
    assert.equal(envelope.panelStatus, row.status, row.name);
    assert.equal(envelope.verdictSeatCount, row.verdicts, row.name);
    assert.deepEqual(envelope.seats.map(seat => [seat.outcome.status, "text" in seat.outcome ? seat.outcome.text : null]),
      texts.map(text => [text === null ? "unavailable" : "reviewed", text]), row.name);
    const transcripts = Object.fromEntries(seats.map((seat, index) => [seat.seat.id, texts[index] ?? ""]));
    assert.equal(adaptReviewEnvelope(envelope, transcripts).ok, true, row.name);
    assert.equal(adaptReviewEnvelope({ ...envelope, verdictSeatCount: -1 }, transcripts).ok, false, row.name);
  }
});

void test("a panel with no verdict exits 2 and replays its failed result without starting again", posix, async context => {
  const fixture = await storedRunFixture(context);
  const starts = join(fixture.repo, "..", "seat-starts");
  fixture.seatAlso(`fs.appendFileSync(${JSON.stringify(starts)}, "started\\n"); console.error("HTTP 429"); process.exit(1);`);
  const requestId = "no-verdict";
  const first = await fixture.run(requestId);
  const replay = await fixture.run(requestId);
  const envelope = JSON.parse(first.output[0]!) as PanelEnvelope;
  assert.equal(first.exitCode, 2);
  assert.equal(envelope.verdictSeatCount, 0);
  assert.equal(envelope.panelStatus, "failed");
  assert.deepEqual(envelope.seats.map(seat => seat.outcome.status), ["unavailable"]);
  assert.match(fixture.errors.join(""), /^No reviewer gave a verdict\.$/mu);
  assert.equal(fixture.sent.length, 1);
  const stored = panelRunInput.parse(fixture.sent[0]!.arguments);
  assert.deepEqual([stored.complete, stored.stopCode], [false, "failed"]);
  assert.ok(envelope.sidecarRunDir);
  const manifest = readReviewRunManifest(envelope.sidecarRunDir);
  assert.equal(manifest.kind, "ok");
  assert.equal(manifest.manifest.status, "failed");
  assert.deepEqual(replay, first);
  assert.equal(readFileSync(starts, "utf8"), "started\n");
});

void test("one verdict from three seats still exits 0 with a failed panel", posix, async context => {
  const fixture = await storedRunFixture(context);
  const gateway = process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
  context.after(() => {
    if (gateway === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
    else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = gateway;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:1/v1";
  const result = await fixture.run("one-verdict", "--include", "qwen3.8,glm-5.3");
  assert.equal(result.output.length, 1, fixture.errors.join(""));
  const envelope = JSON.parse(result.output[0]!) as PanelEnvelope;
  assert.deepEqual([result.exitCode, envelope.verdictSeatCount, envelope.panelStatus, envelope.seats.length], [0, 1, "failed", 3]);
  assert.ok(envelope.seats.every(seat => !seat.notSetUp));
});

void test("a run whose only seat ends with an unverified exit records no count", () => {
  const stopped = { status: "harness_error", reason: "Seat exit unverified" } as const;
  const reviewed = classifyCompletedReview("The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP", null);
  const unknown = { counted: stopped, unverified: true };
  assert.deepEqual([recordedReviewCount([unknown]), recordedReviewCount([unknown, { counted: reviewed, unverified: false }]),
    recordedReviewCount([{ counted: stopped, unverified: false }])], [undefined, 1, 0]);
});

function routeRecord(seats: readonly PanelSeatResult[]) {
  return JSON.parse(JSON.stringify(buildPanelEnvelope(seats, {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: null,
    billing: { detected: "work", requested: "work", overridden: false, useGateway: true, chargedPools: [], warnings: [] },
    selectedSeatIds: seats.map(({ seat }) => seat.id), expectedSeats: seats.length,
  }))) as PanelEnvelope;
}

const unavailableSeat = {
  startedAt: "2026-12-10T00:00:00.000Z", durationMs: 42, durationSource: "measured", timedOut: true,
  outcome: { status: "unavailable", reason: "Seat route unavailable" },
} as const satisfies Omit<PanelSeatResult, "seat">;

void test("records the shared gateway endpoint for both timed-out seats", () => {
  const baseUrl = "http://127.0.0.1:8123/v1";
  const seats = ["qwen3.8-gw", "glm-gw"].map(id => ({
    ...unavailableSeat, route: { kind: "gateway" as const, baseUrl },
    seat: { id, displayName: id, model: id, metered: true, transport: "agentic-harness" as const },
  }));
  const record = routeRecord(seats);
  assert.deepEqual(record.seats.map(({ id, outcome }) => ({ id, ...outcome })), [
    { id: "qwen3.8-gw", ...unavailableSeat.outcome, verdict: null, routeKind: "gateway", endpoint: baseUrl },
    { id: "glm-gw", ...unavailableSeat.outcome, verdict: null, routeKind: "gateway", endpoint: baseUrl },
  ]);
  assert.equal(adaptReviewEnvelope(record, { "qwen3.8-gw": "", "glm-gw": "" }).ok, true);
});

void test("strips endpoint userinfo before storing a seat result", () => {
  const seat = {
    ...unavailableSeat, route: { kind: "direct" as const, baseUrl: "https://example-user:example-password@127.0.0.1/v1beta/openai" },
    seat: { id: "gemini", displayName: "Gemini", model: "gemini", metered: true, transport: "agentic-harness" as const },
  };
  assert.deepEqual(routeRecord([seat]).seats[0]?.outcome, {
    ...unavailableSeat.outcome, verdict: null, routeKind: "direct", endpoint: "https://127.0.0.1/v1beta/openai",
  });
});

void test("only a seat that returned a complete review with a verdict counts", () => {
  const review = "The guard preserves the installed receipt on an invalid deployment.";
  const outcomes = [
    classifyCompletedReview(`${review}\nVERDICT: SHIP`, null),
    classifyCompletedReview(`${review}\nVERDICT: HOLD`, null),
    classifyCompletedReview(review, null),
    classifyCompletedReview("VERDICT: SHIP", null),
    { status: "config_error", reason: "build the committed view", usage: null },
    { status: "no_output", reason: "Review budget expired", usage: null },
    { status: "unavailable", reason: "CLI subscription login unavailable" },
    { status: "harness_error", reason: "Seat could not complete" },
  ] as const;
  assert.equal(countCompleteReviews(outcomes.map(outcome => ({ outcome }))), 2);
});

void test("a verdict from an observer alone still exits 0", posix, async context => {
  const fixture = await storedRunFixture(context);
  const gateway = process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
  context.after(() => {
    if (gateway === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL;
    else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = gateway;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = "http://127.0.0.1:1/v1";
  const result = await fixture.run("observer-verdict", "--exclude", "codex-gpt-6.2-sol", "--include", "codex-gpt-6.1-terra");
  assert.equal(result.output.length, 1, fixture.errors.join(""));
  const envelope = JSON.parse(result.output[0]!) as PanelEnvelope;
  assert.deepEqual(envelope.seats.map(({ id, voteWeight, outcome }) => [id, voteWeight, outcome.verdict]),
    [["codex-gpt-6.1-terra", 0, "SHIP"]]);
  assert.equal(envelope.verdictSeatCount, 0);
  assert.equal(result.exitCode, 0);
  assert.doesNotMatch(fixture.errors.join(""), /^No reviewer gave a verdict\.$/mu);
});
