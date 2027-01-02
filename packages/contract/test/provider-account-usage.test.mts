import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  ACCOUNT_PLANS, accountPlanSchema, accountPlanText, accountRoom, classifyClaudePlan, classifyCodexPlan,
  decodeProviderUsageUpdate, decodeUsageSnapshot, encodeProviderUsageUpdate, encodeUsageSnapshot,
  MAX_PROVIDER_USAGE_BYTES, MAX_USAGE_REPLY_BYTES, MAX_USAGE_SNAPSHOT_BYTES, parseProviderUsageUpdate, parseUsageSnapshot, RESET_NEWS_SOURCES, resetNewsText, usageSummary, weightedUsageSentence,
} from "../src/index.ts";
import { decodeProviderUsageFrame, encodeProviderUsageFrame, isProviderUsageFrame, MAX_GEMINI_USAGE_ROWS, parseProviderUsageEnvelope,
  GEMINI_FAMILY_NAMES, MAX_PROVIDER_USAGE_FRAME_BYTES, PROVIDER_USAGE_FRAME } from "../src/fleet.ts";

const observedAt = "2026-11-22T07:00:00.000Z";
const window = { status: "available", percentUsed: 0, resetAt: null, measuredAt: null };
const unavailable = { status: "unavailable" };
const row = { provider: "claude", displayLabel: null, observedAt, accountState: "active", fiveHour: window, weekly: unavailable };
const update = { version: 2, provider: "claude", status: "available", observedAt, accounts: [] };
const fresh = { status: "fresh", observedAt, accounts: [] };
const unconfigured = { status: "unconfigured" };
const otherProvider = { ...unavailable, reason: "reader-disabled", lastObservedAt: observedAt };
const snapshot = { version: 2, evaluatedAt: observedAt, nextFreshnessInMs: 180_000,
  providers: { claude: fresh, codex: otherProvider } };

void test("usage summary attributes SocialData only when posts status is present", () => {
  const resetNews = { si: "read", when: "unread", announced: ["codex"] };
  const summarize = (news: object) => usageSummary(parseUsageSnapshot({ ...snapshot, resetNews: news })!, Date.parse(observedAt), "UTC");
  const sourceLine = ({ name, url }: { name: string; url: string }) => `Data from ${name}: ${url}`;
  const expected = ["Codex reset announced", "WhenAIReset not read", sourceLine(RESET_NEWS_SOURCES.si), sourceLine(RESET_NEWS_SOURCES.when)];
  assert.equal(summarize(resetNews).split("\n").at(-2), expected.join(" · "));
  const posts = RESET_NEWS_SOURCES.posts;
  for (const status of ["read", "incomplete", "unread", "unpaid", "refused"]) {
    const notice = status === "read" ? [] : [`SocialData ${status === "unread" ? "not read" : status}`];
    const attribution = status === "read" || status === "incomplete" ? [sourceLine(posts)] : [];
    assert.equal(summarize({ ...resetNews, posts: status }).split("\n").at(-2),
      [...expected.slice(0, 2), ...notice, ...expected.slice(2), ...attribution].join(" · "));
  }
  const announcement = { si: "unread" as const, when: "unread" as const, announced: ["codex" as const] };
  assert.equal(resetNewsText(announcement), "Reset news not read");
  assert.equal(resetNewsText({ ...announcement, posts: "unpaid" }),
    "Codex reset announced · SI Resets not read · WhenAIReset not read · SocialData unpaid");
  assert.equal(parseUsageSnapshot({ ...snapshot, resetNews: { ...resetNews, posts: "unknown" } }), undefined);
});

void test("usage summary tells how to fetch the missing Muse usage helper", () => {
  const withMissingHelper = parseUsageSnapshot({ ...snapshot, muse: { status: "unavailable", reason: "helper-unavailable" } })!;
  assert.ok(usageSummary(withMissingHelper, Date.parse(observedAt), "UTC").includes(
    "Muse Code: usage helper unavailable. On the gateway machine, run: cairn model-gateway login",
  ));
});

void test("known-empty usage survives both wire round trips", () => {
  assert.deepEqual(decodeProviderUsageUpdate(encodeProviderUsageUpdate(update)), update);
  assert.deepEqual(decodeUsageSnapshot(encodeUsageSnapshot(snapshot)), snapshot);
});

void test("usage codecs preserve accepted readings and normalize signed zero", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 10_000 }), fc.boolean(), (basisPoints, stale) => {
    const account = { ...row, fiveHour: { ...window, percentUsed: basisPoints / 100 } };
    const payload = { ...update, accounts: [account, account] };
    const planeRow = { ...account, fiveHour: { ...account.fiveHour, stale } };
    const plane = { ...snapshot, providers: { ...snapshot.providers, claude: { ...fresh, accounts: [planeRow, planeRow] } } };
    assert.deepEqual(decodeProviderUsageUpdate(encodeProviderUsageUpdate(payload)), payload);
    assert.deepEqual(decodeUsageSnapshot(encodeUsageSnapshot(plane)), plane);
  }));
  const negativeZero = { ...row, fiveHour: { ...window, percentUsed: -0 } };
  assert.deepEqual(parseProviderUsageUpdate({ ...update, accounts: [negativeZero] }), { ...update, accounts: [row] });
  assert.equal(parseUsageSnapshot({ ...snapshot, nextFreshnessInMs: -0 })?.nextFreshnessInMs, 0);
});

void test("both usage codecs reject private fields and malformed windows", () => {
  for (const badRow of [
    { ...row, email: "private" }, { ...row, vendorId: "private" }, { ...row, alias: "private" },
    ...["masked@label", "bad\u0085label", "\u202Elabel", "\uD800", " spaced "].map((displayLabel) => ({ ...row, displayLabel })),
    ...[-1, 101, Infinity, NaN, "0", undefined].map((percentUsed) => ({ ...row, fiveHour: { ...window, percentUsed } })),
    { ...row, fiveHour: { ...window, resetAt: undefined } },
    { ...row, weekly: { ...unavailable, percentUsed: 0 } }, { ...row, provider: "codex" },
  ]) {
    const payload = { ...update, accounts: [badRow] };
    const planeRow = { ...badRow, fiveHour: { ...badRow.fiveHour, stale: false } };
    const plane = { ...snapshot, providers: { ...snapshot.providers, claude: { ...fresh, accounts: [planeRow] } } };
    assert.equal(encodeProviderUsageUpdate(payload), undefined);
    assert.equal(decodeUsageSnapshot(JSON.stringify(plane)), undefined);
  }
  assert.equal(decodeUsageSnapshot("{"), undefined);
});

void test("measurement skew uses canonical millisecond timestamps in both bodies", () => {
  for (const [measuredAt, valid] of [
    ["2026-11-22T07:00:30.000Z", true], ["2026-11-22T07:00:30.001Z", false],
    ["2026-11-22T07:00:30.0009Z", false], ["2026-02-30T07:00:00.000Z", false],
  ] as const) {
    const fiveHour = { ...window, measuredAt };
    assert.equal(encodeProviderUsageUpdate({ ...update, accounts: [{ ...row, fiveHour }] }) !== undefined, valid);
    const claude = { ...fresh, accounts: [{ ...row, fiveHour: { ...fiveHour, stale: false } }] };
    assert.equal(encodeUsageSnapshot({ ...snapshot, providers: { claude, codex: unconfigured } }) !== undefined, valid);
  }
});

void test("provider failures withdraw readings and unconfigured providers have no deadline", () => {
  const plane = { ...snapshot, nextFreshnessInMs: null, providers: { claude: unconfigured, codex: otherProvider } };
  assert.deepEqual(decodeUsageSnapshot(encodeUsageSnapshot(plane)), plane);
  assert.equal(encodeUsageSnapshot({ ...plane, nextFreshnessInMs: 0 }), undefined);
  assert.equal(encodeUsageSnapshot({ ...plane, providers: { ...plane.providers, codex: { ...otherProvider, accounts: [] } } }), undefined);
  assert.equal(encodeProviderUsageUpdate({ version: 2, provider: "codex", ...otherProvider }), undefined);
});

void test("usage limits count rows, Unicode label characters and complete UTF-8 frames", () => {
  const account = { ...row, displayLabel: "😀".repeat(80) };
  const payload = { ...update, accounts: Array.from({ length: 256 }, () => account) };
  const wire = encodeProviderUsageUpdate(payload);
  assert.ok(wire);
  assert.equal(encodeProviderUsageUpdate({ ...payload, accounts: [...payload.accounts, account] }), undefined);
  assert.equal(encodeProviderUsageUpdate({ ...payload, accounts: [{ ...account, displayLabel: account.displayLabel + "a" }] }), undefined);
  const claude = { ...fresh, accounts: payload.accounts.map((entry) => ({ ...entry, fiveHour: { ...window, stale: false } })) };
  const codex = { ...fresh, accounts: claude.accounts.map((entry) => ({ ...entry, provider: "codex" })) };
  const planeWire = encodeUsageSnapshot({ ...snapshot, providers: { claude, codex } });
  assert.ok(planeWire);
  for (const [decode, text, limit] of [[decodeProviderUsageUpdate, wire, MAX_PROVIDER_USAGE_BYTES],
    [decodeUsageSnapshot, planeWire, MAX_USAGE_SNAPSHOT_BYTES]] as const) {
    const padded = text.padEnd(text.length + limit - Buffer.byteLength(text), " ");
    assert.ok(decode(padded));
    assert.equal(decode(padded + " "), undefined);
  }
});

void test("usage envelopes bound UTF-8 while leaving provider bodies opaque", () => {
  const frame = { type: PROVIDER_USAGE_FRAME, provider: "claude", generation: 2, revision: 1, pollNonce: "42",
    body: "🧪".repeat(MAX_PROVIDER_USAGE_BYTES / 4) } as const;
  const text = encodeProviderUsageFrame(frame);
  assert.ok(text);
  assert.equal(isProviderUsageFrame(text), true);
  assert.deepEqual(decodeProviderUsageFrame(text), frame);
  const extra = parseProviderUsageEnvelope(JSON.stringify({ ...frame, body: "{}", ["__proto__"]: {} }));
  assert.ok(extra);
  assert.equal(extra.body, undefined);
  assert.ok(encodeProviderUsageFrame({ ...frame, body: frame.body + "!" }) === undefined, "UTF-8 body exceeds the limit");
  assert.equal(encodeProviderUsageFrame({ ...frame, body: "\\".repeat(MAX_PROVIDER_USAGE_BYTES) }), undefined);
  assert.equal(decodeProviderUsageFrame(text.padEnd(text.length + MAX_PROVIDER_USAGE_FRAME_BYTES - Buffer.byteLength(text) + 1)), undefined);
  assert.equal(decodeProviderUsageFrame(JSON.stringify({ ...frame, generation: 0 })), undefined);
});

void test("both usage codecs require a closed account state", () => {
  const both = (accountRow: object) => {
    const planeRow = { ...accountRow, fiveHour: { ...window, stale: false } };
    const plane = { ...snapshot, providers: { ...snapshot.providers, claude: { ...fresh, accounts: [planeRow] } } };
    return [encodeProviderUsageUpdate({ ...update, accounts: [accountRow] }), encodeUsageSnapshot(plane)];
  };
  for (const accountState of ["active", "sign-in-required", "refused", "off", "unknown"]) {
    assert.ok(both({ ...row, accountState }).every((wire) => wire !== undefined), accountState);
  }
  const { accountState, ...missing } = row;
  assert.equal(accountState, "active");
  for (const badRow of [missing, { ...row, accountState: "reauth_required" }, { ...row, accountState: null }]) {
    assert.deepEqual(both(badRow), [undefined, undefined]);
  }
});

void test("the largest possible usage snapshot with Gemini windows fits both snapshot and reply caps", () => {
  const maxWindow = { status: "available" as const, percentUsed: 99.99999999999999, resetAt: observedAt, measuredAt: observedAt, stale: false };
  const maxClaudeRow = {
    provider: "claude" as const, displayLabel: "😀".repeat(80), observedAt, accountState: "sign-in-required" as const,
    plan: { kind: "priced" as const, id: "claude-max-20x" as const, name: "Max 20x", monthlyDollars: 200 },
    fiveHour: maxWindow, weekly: maxWindow,
  };
  const maxClaude = { status: "fresh" as const, observedAt, accounts: Array.from({ length: 256 }, () => maxClaudeRow) };
  const maxCodex = { status: "fresh" as const, observedAt, accounts: maxClaude.accounts.map((entry) => ({ ...entry, provider: "codex" as const })) };
  const maxCounts = {
    success: Number.MAX_SAFE_INTEGER, failed: Number.MAX_SAFE_INTEGER,
    recent: { success: Number.MAX_SAFE_INTEGER, failed: Number.MAX_SAFE_INTEGER },
  };
  const maxGeminiWindow = { status: "available" as const, percentUsed: 100, resetAt: observedAt, measuredAt: observedAt, stale: false };
  const maxGeminiAccount = {
    state: "sign-in-required" as const, pausedUntil: observedAt, counts: maxCounts,
    fiveHour: maxGeminiWindow, weekly: maxGeminiWindow,
  };
  const maxGeminiKey = { fingerprint: "f".repeat(64), state: "unavailable" as const, counts: maxCounts };
  const full = {
    version: 2 as const, evaluatedAt: observedAt, nextFreshnessInMs: 180_000,
    providers: { claude: maxClaude, codex: maxCodex },
    muse: { status: "available" as const, measuredAt: observedAt,
      fiveHour: { percentUsed: 100, resetAt: observedAt }, weekly: { percentUsed: 100, resetAt: observedAt },
      stale: { fiveHour: false, weekly: false } },
    gemini: {
      status: "available" as const,
      accounts: { status: "read" as const, rows: Array.from({ length: MAX_GEMINI_USAGE_ROWS }, () => maxGeminiAccount), readAt: observedAt, stale: false },
      keys: { status: "read" as const, rows: Array.from({ length: MAX_GEMINI_USAGE_ROWS }, () => maxGeminiKey), readAt: observedAt, stale: false },
      pausedModels: [
        { family: "neon" as const, until: observedAt },
        { family: "hydrogen" as const, until: observedAt },
        { family: "helium" as const, until: observedAt },
        { family: "flash" as const, until: observedAt },
      ],
      limitsReading: true as const,
    },
  };
  assert.deepEqual(GEMINI_FAMILY_NAMES, { neon: "Neon", hydrogen: "Hydrogen", helium: "Helium", flash: "Flash" });
  const encoded = encodeUsageSnapshot(full);
  assert.ok(encoded !== undefined, "largest possible snapshot must fit MAX_USAGE_SNAPSHOT_BYTES");
  assert.ok(2 * MAX_PROVIDER_USAGE_BYTES + Buffer.byteLength(JSON.stringify({ gemini: full.gemini, muse: full.muse })) < MAX_USAGE_SNAPSHOT_BYTES,
    "snapshot cap must cover two full provider budgets plus the largest Gemini and Muse payloads");
  assert.deepEqual(decodeUsageSnapshot(encoded), full);
  const longest = { machine: "x".repeat(64) };
  const frame = JSON.stringify({
    type: "usage.snapshot", requestId: "x".repeat(64), snapshot: encoded,
    balancers: { claude: longest, codex: longest, gemini: longest },
  });
  assert.ok(Buffer.byteLength(frame) <= MAX_USAGE_REPLY_BYTES, "largest possible frame must fit MAX_USAGE_REPLY_BYTES");
});

void test("ACCOUNT_PLANS holds exactly the four priced plans and plan codecs enforce the table", () => {
  assert.deepEqual(ACCOUNT_PLANS, {
    "codex-promax": { name: "Pro Max", monthlyDollars: 500 }, "codex-prolite": { name: "Pro Lite", monthlyDollars: 100 },
    "claude-max-20x": { name: "Max 20x", monthlyDollars: 200 }, "claude-max-5x": { name: "Max 5x", monthlyDollars: 100 },
  });
  assert.deepEqual([classifyCodexPlan("promax"), classifyCodexPlan("prolite"), classifyCodexPlan("plus"), classifyCodexPlan(undefined)], [
    { kind: "priced", id: "codex-promax", name: "Pro Max", monthlyDollars: 500 },
    { kind: "priced", id: "codex-prolite", name: "Pro Lite", monthlyDollars: 100 }, { kind: "unknown" }, { kind: "unknown" },
  ]);
  assert.deepEqual([
    classifyClaudePlan({ organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" }),
    classifyClaudePlan({ organizationType: "claude_max", rateLimitTier: "default_claude_max_5x" }),
    classifyClaudePlan({ organizationType: "claude_team", rateLimitTier: "default_claude_max_5x", seatTier: "team_tier_1" }),
    classifyClaudePlan({ organizationType: "claude_enterprise", rateLimitTier: "default_claude_zero", seatTier: "enterprise_usage_based" }),
    classifyClaudePlan({ organizationType: "claude_enterprise", rateLimitTier: "other" }),
  ], [
    { kind: "priced", id: "claude-max-20x", name: "Max 20x", monthlyDollars: 200 },
    { kind: "priced", id: "claude-max-5x", name: "Max 5x", monthlyDollars: 100 },
    { kind: "unpriced", name: "Team" }, { kind: "billed-per-use" }, { kind: "unknown" },
  ]);
  assert.equal(accountPlanSchema.safeParse({ kind: "priced", id: "codex-promax", name: "Pro Max", monthlyDollars: 100 }).success, false);
  assert.equal(accountPlanSchema.safeParse({ kind: "unpriced", name: "secret-tier" }).success, false);
  assert.equal(accountPlanSchema.safeParse({ kind: "unknown", extra: "x" }).success, false);
  assert.deepEqual([
    accountPlanText(classifyClaudePlan({ organizationType: "claude_max", rateLimitTier: "default_claude_max_20x" })),
    accountPlanText(classifyCodexPlan("promax")), accountPlanText({ kind: "billed-per-use" }), accountPlanText(undefined),
  ], ["Max 20x, 200 dollars", "Pro Max, 500 dollars", "billed per use", "plan unknown"]);
});

void test("weightedUsageSentence weights by plan price, reports reset share, excludes non-countable accounts, and hides room for billed-per-use", () => {
  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const format = (instant: number) => new Date(instant).toISOString().slice(11, 16);
  const priced = (monthlyDollars: number) => monthlyDollars === 500
    ? classifyCodexPlan("promax") : classifyCodexPlan("prolite");
  const week = (percentUsed: number, resetAt: string | null, stale = false) =>
    ({ status: "available" as const, percentUsed, resetAt, stale });
  const weighted = [
    { accountState: "active" as const, plan: priced(500), weekly: week(50, "2027-01-06T12:00:00.000Z") },
    { accountState: "active" as const, plan: priced(100), weekly: week(100, "2027-01-02T00:00:00.000Z") },
    { accountState: "active" as const, plan: priced(100), weekly: week(100, "2027-01-04T12:00:00.000Z") },
  ];
  assert.equal(weightedUsageSentence(weighted, now, format),
    "64% used, 14% back within a day (weighted by plan price)");
  const later = [
    { ...weighted[0]!, weekly: week(50, "2027-01-06T12:00:00.000Z") },
    { ...weighted[1]!, weekly: week(100, "2027-01-04T15:30:00.000Z") },
    { ...weighted[2]!, weekly: week(100, "2027-01-05T12:00:00.000Z") },
  ];
  assert.equal(weightedUsageSentence(later, now, format),
    "64% used, 14% back at 15:30 (weighted by plan price)");
  const withExcluded = [
    ...weighted,
    { accountState: "off" as const, plan: priced(100), weekly: week(0, null) },
    { accountState: "sign-in-required" as const, plan: priced(100), weekly: week(0, null) },
    { accountState: "active" as const, plan: { kind: "billed-per-use" as const }, weekly: week(0, null) },
    { accountState: "active" as const, plan: { kind: "unpriced" as const, name: "Team" as const }, weekly: week(0, null) },
    { accountState: "active" as const, plan: { kind: "unknown" as const }, weekly: week(0, null) },
    { accountState: "active" as const, plan: priced(100), weekly: { status: "unavailable" as const } },
    { accountState: "active" as const, plan: priced(100), weekly: week(20, null, true) },
  ];
  const reasons = "left out: 1 turned off, 1 without a sign-in, 1 billed per use, 1 price unknown, 1 plan unknown, 1 missing reading, 1 old reading";
  assert.equal(weightedUsageSentence(withExcluded, now, format), `64% used, 14% back within a day (weighted by plan price; ${reasons})`);
  assert.equal(weightedUsageSentence(withExcluded.slice(3), now, format), `plan price: nothing to count (${reasons})`);
  assert.equal(accountRoom({
    provider: "claude", displayLabel: null, observedAt, accountState: "active", plan: { kind: "billed-per-use" },
    fiveHour: { status: "available", percentUsed: 0, resetAt: null, measuredAt: null, stale: false },
    weekly: { status: "available", percentUsed: 0, resetAt: null, measuredAt: null, stale: false },
  }), null);
  const full = { provider: "claude" as const, displayLabel: "Full", observedAt, accountState: "active" as const, plan: classifyClaudePlan({ organizationType: "claude_max", rateLimitTier: "default_claude_max_5x" }),
    fiveHour: { status: "available" as const, percentUsed: 100, resetAt: "2027-01-01T14:00:00.000Z", measuredAt: null, stale: false },
    weekly: { status: "available" as const, percentUsed: 100, resetAt: "2027-01-01T14:00:00.000Z", measuredAt: null, stale: false } };
  const billed = { ...full, displayLabel: "Pay", plan: { kind: "billed-per-use" as const },
    fiveHour: { status: "unavailable" as const }, weekly: { status: "available" as const, percentUsed: 0, resetAt: null, measuredAt: null, stale: false } };
  const pool = (accounts: typeof full[] | (typeof full | typeof billed)[]) => usageSummary({ version: 2, evaluatedAt: observedAt, nextFreshnessInMs: 60_000,
    providers: { claude: { status: "fresh", observedAt, accounts }, codex: { status: "unconfigured" } } }, now, "UTC").split("\n")[0];
  assert.equal(pool([full, billed]), "Claude: 0 of 1 accounts can take requests. Week used: 100%. Next one free: 2:00 PM");
  assert.equal(pool([billed]), "Claude: only billed-per-use accounts are sharing the work");
});
