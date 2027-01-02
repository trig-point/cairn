import assert from "node:assert/strict";
import { test } from "node:test";
import * as contract from "@cairn/contract";
import { approachSeats } from "../src/approach-seat.ts";
import { formatReviewSeatDisplayName, optInReviewSeatIds, pausedSeatIds, reviewPanelProfile, reviewPanelRoster, resolveReviewRoster } from "../src/review-admission/profile.ts";
import { neonReviewEffort } from "../src/seat-neon.ts";

const { GEMINI_HELIUM_MODEL, defaultReviewModelSettings, reviewSeatIdentity, reviewConventionsIdentity } = contract;

void test("formatReviewSeatDisplayName derives CLI, direct, gateway, conventions and agy labels from model and effort", () => {
  const cases = [
    [{ model: "gpt-6.2-sol", effort: "xhigh" }, "gpt-6.2-sol (xhigh)"],
    [{ model: "gpt-6.1-terra", effort: "xhigh" }, "gpt-6.1-terra (xhigh)"],
    [{ model: "claude-sonnet-5-6", effort: "high" }, "claude-sonnet-5-6 (high)"],
    [{ model: "claude-opus-5-6", effort: "high" }, "claude-opus-5-6 (high)"],
    [{ model: "muse-wonder-1.0", effort: "high" }, "muse-wonder-1.0 (high)"],
    [{ model: "muse-ember-1.1", effort: "max" }, "muse-ember-1.1 (max)"],
    [{ model: "gemini-4-neon", effort: "xhigh" }, "gemini-4-neon (xhigh)"],
    [{ model: "glm-5.4", effort: "high", qualifier: "gateway" as const }, "glm-5.4 (high, gateway)"],
    [{ model: "deepseek-v4.1-flash-1214", effort: "high", qualifier: "gateway" as const }, "deepseek-v4.1-flash-1214 (high, gateway)"],
    [{ model: "kimi-k3.1-pro", effort: "high", qualifier: "gateway" as const }, "kimi-k3.1-pro (high, gateway)"],
    [{ model: "minimax-m3.1-flash", effort: "high", qualifier: "gateway" as const }, "minimax-m3.1-flash (high, gateway)"],
    [{ model: "ember-1", effort: "high", qualifier: "gateway" as const }, "ember-1 (high, gateway)"],
    [{ model: "qwen3.8-2.4t-a95b", effort: "default", qualifier: "gateway" as const }, "qwen3.8-2.4t-a95b (default, gateway)"],
    [{ model: "claude-sonnet-5-6", effort: "high", qualifier: "conventions" as const }, "claude-sonnet-5-6 (high, conventions)"],
    [{ model: "gemini-4-neon", effort: neonReviewEffort, qualifier: "agy" as const }, `gemini-4-neon (${neonReviewEffort}, agy)`],
    [{ model: GEMINI_HELIUM_MODEL, effort: neonReviewEffort, qualifier: "agy" as const }, `${GEMINI_HELIUM_MODEL} (${neonReviewEffort}, agy)`],
    [{ model: "gemini-4-neon", qualifier: "agy" as const }, "gemini-4-neon (agy)"],
    [{ model: "gpt-6.2-sol" }, "gpt-6.2-sol"],
  ] as const;
  for (const [input, expected] of cases) {
    assert.equal(formatReviewSeatDisplayName(input), expected, JSON.stringify(input));
  }
});

void test("every roster seat displayName carries its exact model and effort and stays unique", () => {
  const displayNames = new Set<string>();
  for (const seat of reviewPanelRoster) {
    assert.ok(seat.displayName.length > 0, seat.id);
    assert.ok(seat.displayName.includes(seat.model), `${seat.id}: ${seat.displayName} lacks ${seat.model}`);
    if ("effort" in seat) {
      assert.ok(seat.displayName.includes(seat.effort), `${seat.id}: ${seat.displayName} lacks ${seat.effort}`);
    }
    assert.ok(!displayNames.has(seat.displayName), `duplicate displayName ${seat.displayName}`);
    displayNames.add(seat.displayName);
  }
  assert.equal(displayNames.size, reviewPanelRoster.length);
  const byId = new Map(reviewPanelRoster.map(seat => [seat.id, seat.displayName]));
  assert.equal(byId.get("sonnet"), "claude-sonnet-5-6 (high)");
  assert.equal(byId.get("conventions"), "claude-sonnet-5-6 (high, conventions)");
  assert.notEqual(byId.get("sonnet"), byId.get("conventions"));
  assert.equal(byId.get("gemini-4-neon"), "gemini-4-neon (xhigh)");
  assert.equal(byId.get("neon-agy"), `gemini-4-neon (${neonReviewEffort}, agy)`);
  assert.notEqual(byId.get("gemini-4-neon"), byId.get("neon-agy"));
});

void test("reviewPanelProfile keeps the same key when only a seat label changes", context => {
  const seat = reviewPanelRoster.find(seat => seat.id === "neon-agy");
  assert.ok(seat);
  const input = { seatIds: [seat.id] };
  const original = reviewPanelProfile(input);
  const displayName = seat.displayName;

  context.after(() => { Object.defineProperty(seat, "displayName", { value: displayName }); });
  Object.defineProperty(seat, "displayName", { value: "Renamed Gemini seat" });

  assert.equal(reviewPanelProfile(input).key, original.key);
});

void test("review settings preserve the live review and approach rows and caller IDs", () => {
  assert.equal(typeof defaultReviewModelSettings, "function");
  const settings = defaultReviewModelSettings();
  const review = reviewPanelRoster.filter(seat => seat.kind !== "conventions" && seat.id !== "gemini-4-neon");
  assert.deepEqual(settings.full, review.map(seat => ({
    provider: seat.kind === "sonnet" ? "claude" : seat.kind === "direct" || seat.kind === "neon" ? "gemini" : seat.kind,
    model: seat.model, effort: seat.kind === "neon" ? neonReviewEffort : seat.effort,
    on: !optInReviewSeatIds.has(seat.id) && !pausedSeatIds.includes(seat.callerId),
  })));
  assert.deepEqual(settings.full.map(row => {
    const seat = reviewSeatIdentity("review", row.provider, row.model, row.effort);
    return [seat.id, seat.callerName, seat.pool, seat.whenAlone, seat.readsFolder];
  }), review.map(seat => [seat.id, seat.callerId, seat.pool, seat.whenAlone === true, seat.kind === "gateway" || seat.kind === "direct"]));
  assert.deepEqual(settings.approach, approachSeats.map(seat => ({
    provider: seat.kind, model: seat.model, effort: seat.effort, on: seat.id !== "claude-fable",
  })));
  assert.deepEqual(settings.approach.map(row => {
    const seat = reviewSeatIdentity("approach", row.provider, row.model, row.effort);
    return [seat.id, seat.callerName];
  }), approachSeats.map(seat => [seat.id, seat.id]));
  const conventions = reviewPanelRoster.find(seat => seat.kind === "conventions");
  assert.ok(conventions && "effort" in conventions);
  assert.deepEqual(settings.conventions, { model: conventions.model, effort: conventions.effort });
  assert.deepEqual(reviewConventionsIdentity, {
    id: conventions.id, callerName: conventions.callerId, pool: conventions.pool, voting: false,
    company: "anthropic", readsFolder: false, isMuse: false, temperature: undefined,
  });
});

void test("an added review model in each provider keeps its execution settings", () => {
  const choices = [
    { provider: "codex", model: "gpt-6.3-astra", effort: "max", on: true },
    { provider: "claude", model: "claude-sonnet-5-7", effort: "xhigh", on: true },
    { provider: "muse", model: "muse-wonder-2.0", effort: "high", on: true },
    { provider: "gemini", model: "gemini-5-neon", effort: "medium", on: true },
    { provider: "gateway", model: "deepseek-v5", effort: "low", on: true },
  ] as const;
  const roster = resolveReviewRoster([...choices], { model: "claude-opus-5-7", effort: "max" });
  assert.deepEqual(roster.map(({ seat, provider, effort }) => [provider, seat.model, effort, seat.kind,
    "tokens" in seat ? seat.tokens : undefined, "temperature" in seat ? seat.temperature : undefined, seat.voteWeight]), [
    ["codex", "gpt-6.3-astra", "max", "codex", undefined, undefined, undefined],
    ["claude", "claude-sonnet-5-7", "xhigh", "sonnet", undefined, undefined, undefined],
    ["muse", "muse-wonder-2.0", "high", "muse", undefined, undefined, undefined],
    ["gemini", "gemini-5-neon", "medium", "gemini", 65_536, undefined, undefined],
    ["gateway", "deepseek-v5", "low", "gateway", 131_072, 1, undefined],
    ["claude", "claude-opus-5-7", "max", "conventions", undefined, undefined, undefined],
  ]);
  const seats = roster.map(row => row.seat);
  assert.doesNotThrow(() => reviewPanelProfile({ seatIds: seats.map(seat => seat.id) }, seats));
});

void test("conventions votes in the fallback and in a supplied roster", () => {
  const fallback = reviewPanelRoster.find(seat => seat.kind === "conventions");
  const supplied = resolveReviewRoster([], { model: "claude-opus-5-7", effort: "max" })
    .find(({ seat }) => seat.kind === "conventions")?.seat;
  assert.ok(fallback && supplied);
  assert.equal(fallback.voteWeight, undefined, "built-in conventions");
  assert.equal(supplied.voteWeight, undefined, "supplied conventions");
});

void test("full, cheap and fast defaults resolve to the existing reviewers", () => {
  const defaults = defaultReviewModelSettings();
  const conventions = reviewPanelRoster.find(seat => seat.kind === "conventions");
  assert.ok(conventions);
  const expected = {
    full: reviewPanelRoster.filter(seat => !pausedSeatIds.includes(seat.id)),
    cheap: reviewPanelRoster.filter(seat => ["codex-gpt-6.2-sol", "sonnet", "conventions", "neon-agy"].includes(seat.id)),
    fast: reviewPanelRoster.filter(seat => ["codex-gpt-6.2-sol", "sonnet", "conventions"].includes(seat.id)),
  };
  for (const list of ["full", "cheap", "fast"] as const) {
    const resolved = resolveReviewRoster(defaults[list], defaults.conventions);
    const seats = resolved.map(row => row.seat);
    assert.deepEqual(seats, expected[list], list);
    const input = { seatIds: seats.map(seat => seat.id) };
    assert.equal(reviewPanelProfile(input, seats).key, reviewPanelProfile(input).key, list);
    assert.equal(resolved.find(row => row.seat.kind === "conventions")?.selection, "default");
  }
});

void test("changing a built-in review effort preserves the reviewer's other settings", () => {
  const { full, conventions } = defaultReviewModelSettings();
  for (const row of full) {
    const effort = "low";
    const original = resolveReviewRoster([row], conventions).find(entry => entry.seat.kind !== "conventions");
    const changed = resolveReviewRoster([{ ...row, effort }], conventions).find(entry => entry.seat.kind !== "conventions");
    assert.ok(original && changed);
    const { id } = reviewSeatIdentity("review", row.provider, row.model, effort);
    assert.deepEqual(changed.seat, { ...original.seat, id, effort, displayName: changed.seat.displayName }, row.model);
    const before = contract.parseReviewSeatId(original.seat.id, "review");
    const after = contract.parseReviewSeatId(id, "review");
    assert.equal(before?.kind, "reviewer");
    assert.deepEqual(after, { ...before, effort, ...(original.seat.id === "hydrogen-agy" && { name: GEMINI_HELIUM_MODEL }) }, row.model);
    assert.equal(changed.selection, original.selection, row.model);
  }
});
