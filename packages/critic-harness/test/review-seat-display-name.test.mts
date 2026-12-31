import assert from "node:assert/strict";
import { test } from "node:test";
import { GEMINI_HELIUM_MODEL } from "@cairn/contract";
import { formatReviewSeatDisplayName, reviewPanelProfile, reviewPanelRoster } from "../src/review-admission/profile.ts";
import { neonReviewEffort } from "../src/seat-neon.ts";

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
