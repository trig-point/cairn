import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { USAGE_LIMITS_WAIT_MS, USAGE_REQUEST_DEADLINE_MS } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols, usageSummary, type GeminiAccountUsage, type GeminiKeyUsage, type UsageSnapshot } from "@cairn/contract/fleet";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { runUsageCommand } from "../src/usage-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { spawnCairnBin } from "./support/installation-home-guard.mts";
import { REMOTE_NODE, startFakePlane } from "./support/setup-plane.mts";
void test("usage validates a correlated machine snapshot before choosing output and exit status", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-usage-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const secret = randomBytes(32).toString("base64url");
  const protocols = machineSubprotocols(secret);
  const clean = { version: 2, evaluatedAt: "2026-11-22T00:00:00.000Z", nextFreshnessInMs: null,
    providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } } satisfies UsageSnapshot;
  const degraded = { ...clean, providers: { ...clean.providers, claude: { status: "unavailable", reason: "stale", lastObservedAt: null } } } satisfies UsageSnapshot;
  const muse = { ...clean, muse: { fiveHour: { percentUsed: 0, resetAt: null }, weekly: "not-reported",
    status: "available", measuredAt: clean.evaluatedAt,
    stale: { fiveHour: false, weekly: false } } } satisfies UsageSnapshot;
  const partial = { ...clean, nextFreshnessInMs: 100, providers: { claude: { status: "fresh", observedAt: clean.evaluatedAt, accounts: [{
    provider: "claude", displayLabel: "Plan", observedAt: clean.evaluatedAt, accountState: "active", fiveHour: { status: "unavailable" },
    weekly: { status: "available", percentUsed: 15, resetAt: null, measuredAt: null, stale: false },
  }] }, codex: clean.providers.codex } } satisfies UsageSnapshot;
  const signedOut = { ...partial, providers: { ...partial.providers, claude: { ...partial.providers.claude,
    accounts: partial.providers.claude.accounts.map(row => ({ ...row, accountState: "sign-in-required" as const })) } } } satisfies UsageSnapshot;
  let payload: unknown = clean;
  const plane = await startFakePlane({ statuses: [], protocols, path: "/lane", usageReplies: (requestId, version) => [
    { type: "usage.snapshot", requestId: "unrelated", snapshot: JSON.stringify(degraded) },
    version === 2 && payload !== null ? { type: "usage.snapshot", requestId, snapshot: JSON.stringify(payload) }
      : { type: "error", requestId, code: "unauthorized", message: `${secret}\nprivate response` },
  ] });
  context.after(plane.close);
  const config = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: plane.endpoint.url });
  const credentialPath = config.connector!.uplink.credentialPath;
  const configPath = resolveConfigFilePath(environment);
  for (const [path, value] of [[configPath, config], [credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  for (const [args, input, exit, output] of [[[], clean, 0, "No shared accounts in use"], [["--json"], partial, 0, partial], [["--json"], signedOut, 0, signedOut], [[], degraded, 2, `Claude: old reading\nCodex: no shared accounts in use\nGemini: no shared accounts in use\nTimes: ${new Intl.DateTimeFormat("en-US", { timeZoneName: "longGeneric" }).formatToParts(Date.now()).find(part => part.type === "timeZoneName")?.value}`], [["--json"], degraded, 2, degraded],
    [["--json"], muse, 0, muse], [["--json", "--json"], null, 64, undefined], [[], { ...clean, private: secret }, 1, undefined], [[], null, 1, undefined]] as const) {
    payload = input;
    const stdout: string[] = [], stderr: string[] = [];
    const requests = plane.received.length;
    assert.equal(await runUsageCommand(args, { environment, print: line => stdout.push(line), warn: line => stderr.push(line) }), exit);
    // The JSON is compared as text: `--json` prints the snapshot exactly as it was before the summary existed.
    assert.deepEqual(stdout, output === undefined ? [] : [typeof output === "string" ? output : JSON.stringify(output)]);
    assert.deepEqual(stderr, exit === 1 ? ["cairn: Could not read account usage"] : []);
    assert.deepEqual(plane.received.slice(requests).map(message => message.type), exit === 64 ? [] : ["hello", "usage.get"]);
  }
  assert.equal(plane.handshakeHeaders[0]?.["sec-websocket-protocol"], protocols.join(","));
  const debugGuard = spawnCairnBin(process.execPath, ["--input-type=module", "--eval",
    `import {openPlaneConnection} from ${JSON.stringify(import.meta.resolve("@cairn/host-service/plane-client"))};
    await openPlaneConnection({url:"invalid", protocols:[], headers:{}, credentialFiles:[]}, new AbortController().signal);`],
  { env: { ...process.env, ...environment, NODE_DEBUG: "n*t" }, encoding: "utf8", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS });
  assert.match(debugGuard.stderr, /Disable network debug logging for plane connections/u);
});

type Claude = Extract<UsageSnapshot["providers"]["claude"], { status: "fresh" }>["accounts"][number];
type Week = Claude["weekly"];
const used = (percentUsed: number, resetAt: string | null = null, stale = false): Week =>
  ({ status: "available", percentUsed, resetAt, measuredAt: null, stale });
const account = (displayLabel: string | null, fiveHour: Week, weekly: Week, accountState: Claude["accountState"] = "active"): Claude =>
  ({ provider: "claude", displayLabel, observedAt: "2026-12-28T12:00:00.000Z", accountState, fiveHour, weekly });
const unread: Week = { status: "unavailable" };
const pool = (...accounts: Claude[]): UsageSnapshot => ({ version: 2, evaluatedAt: "2026-12-28T12:00:00.000Z", nextFreshnessInMs: 100,
  providers: { claude: { status: "fresh", observedAt: "2026-12-28T12:00:00.000Z", accounts }, codex: { status: "unconfigured" } } });
const work = account("work", used(100, "2026-12-28T14:10:00.000Z"), used(66, "2027-01-01T18:00:00.000Z"));
const spare = account(null, used(48, "2026-12-28T16:00:00.000Z"), used(56.00000000000001, "2026-12-28T21:00:00.000Z"));
const weekOnly = account(null, unread, used(23, "2027-01-03T19:12:00.000Z"));

const geminiRead = (accounts: readonly GeminiAccountUsage["state"][], keys: readonly GeminiKeyUsage["state"][] = [], oldKeys = false): Pick<UsageSnapshot, "gemini"> => ({ gemini: { status: "available",
  accounts: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false, rows: accounts.map(state => ({ state, pausedUntil: null, counts: null })) },
  keys: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: oldKeys, rows: keys.map(state => ({ fingerprint: "a".repeat(64), state, counts: null })) } } });
const weekOnlyLines = [
  "Claude: 1 of 1 accounts can take requests. Week used: 23%. First week resets: Jan 3, 7:12 PM",
  "  plan price: nothing to count (left out: 1 plan unknown)",
  "  Claude 1  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM"] as const;

void test("the usage summary counts the accounts that can take requests and gives one time", () => {
  for (const [name, accounts, lines, gemini, geminiLines, timeZone] of [
    ["one of three full", [work, spare, weekOnly], [
      "Claude: 2 of 3 accounts can take requests. Week used: 23% to 66%. Next one free: 2:10 PM",
      "  plan price: nothing to count (left out: 3 plan unknown)",
      "  work      plan unknown · 5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  plan unknown · 5 hours 48%, resets 4:00 PM · week 56%, resets 9:00 PM",
      "  Claude 3  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM"]],
    ["all full", [work, account(null, used(100, "2026-12-28T13:00:00.000Z"), used(100, "2027-01-02T08:00:00.000Z"))], [
      "Claude: 0 of 2 accounts can take requests. Week used: 66% to 100%. Next one free: 2:10 PM",
      "  plan price: nothing to count (left out: 2 plan unknown)",
      "  work      plan unknown · 5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  plan unknown · 5 hours 100%, resets 1:00 PM · week 100%, resets Jan 2, 8:00 AM"]],
    ["all full, one with no reset", [work, account(null, used(100), used(40))], [
      "Claude: 0 of 2 accounts can take requests. Week used: 40% to 66%.",
      "  plan price: nothing to count (left out: 2 plan unknown)",
      "  work      plan unknown · 5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  plan unknown · 5 hours 100% · week 40%"]],
    ["missing and old readings", [weekOnly, account(null, unread, unread), account(null, used(3), used(99, null, true))], [
      "Claude: 1 of 3 accounts can take requests. 2 not known. Week used: 23%. First week resets: Jan 3, 7:12 PM",
      "  plan price: nothing to count (left out: 3 plan unknown)",
      "  Claude 1  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM",
      "  Claude 2  plan unknown · 5 hours not reported · week not read",
      "  Claude 3  plan unknown · 5 hours 3% · week old reading"]],
    ["turned off and signed out", [weekOnly, account(null, unread, unread, "off"), account("spare", unread, unread, "sign-in-required")], [
      "Claude: 1 of 1 accounts can take requests. Week used: 23%. First week resets: Jan 3, 7:12 PM",
      "  plan price: nothing to count (left out: 1 turned off, 1 without a sign-in, 1 plan unknown)",
      "  Claude 1  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM",
      "  Claude 2  plan unknown · turned off",
      "  spare     plan unknown · needs a sign-in"]],
    ["Gemini with no keys", [weekOnly], weekOnlyLines, geminiRead(["active"]),
      ["Gemini: 1 of 1 accounts active", "  Gemini 1  5 hours not read · week not read"]],
    ["Gemini with no accounts or keys", [weekOnly], weekOnlyLines, geminiRead([]), ["Gemini: no accounts or keys"]],
    ["week full, old 5-hour reading", [account(null, used(100, "2027-01-05T00:00:00.000Z", true), used(100, "2027-01-02T08:00:00.000Z")), weekOnly], [
      "Claude: 1 of 2 accounts can take requests. Week used: 23% to 100%. Next one free: Jan 2, 8:00 AM",
      "  plan price: nothing to count (left out: 2 plan unknown)",
      "  Claude 1  plan unknown · 5 hours old reading · week 100%, resets Jan 2, 8:00 AM",
      "  Claude 2  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM"]],
    ["Gemini states not known", [weekOnly], weekOnlyLines, geminiRead(["active", "unknown", "off"], [null, null]), [
      "Gemini: 1 of 3 accounts active (1 not known), state of 2 keys not known",
      "  Gemini 1      5 hours not read · week not read",
      "  Gemini 2      state not known · 5 hours not read · week not read",
      "  Gemini 3      turned off",
      "  Gemini key 1  state not known · requests not read",
      "  Gemini key 2  state not known · requests not read"]],
    ["one full, one not known", [work, account(null, unread, unread)], [
      "Claude: 0 of 2 accounts can take requests. 1 not known. Week used: 66%.",
      "  plan price: nothing to count (left out: 2 plan unknown)",
      "  work      plan unknown · 5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  plan unknown · 5 hours not reported · week not read"]],
    ["Gemini with an old reading of no keys", [weekOnly], weekOnlyLines, geminiRead(["active"], [], true),
      ["Gemini: 1 of 1 accounts active, no keys (old reading)", "  Gemini 1  5 hours not read · week not read"]],
    ["times in the Eastern zone", [weekOnly], [weekOnlyLines[0].replace("7:12 PM", "2:12 PM"), weekOnlyLines[1], weekOnlyLines[2].replace("7:12 PM", "2:12 PM")],
      undefined, undefined, "America/New_York"],
    ["first week reset of an account whose room is not known", [account(null, used(3, null, true), used(10, "2026-12-29T19:12:00.000Z")), weekOnly], [
      "Claude: 1 of 2 accounts can take requests. 1 not known. Week used: 10% to 23%. First week resets: Dec 29, 7:12 PM",
      "  plan price: nothing to count (left out: 2 plan unknown)",
      "  Claude 1  plan unknown · 5 hours old reading · week 10%, resets Dec 29, 7:12 PM",
      "  Claude 2  plan unknown · 5 hours not reported · week 23%, resets Jan 3, 7:12 PM"]],
  ] as const) {
    assert.deepEqual(usageSummary({ ...pool(...accounts), ...gemini }, Date.parse("2026-12-28T12:00:00.000Z"), timeZone ?? "UTC").split("\n"),
      [...lines, "Codex: no shared accounts in use", ...geminiLines ?? ["Gemini: no shared accounts in use"],
        `Times: ${timeZone === undefined ? "GMT+00:00" : "Eastern Time"}`], name);
  }
});

void test("the usage summary lists each Gemini account and key without its fingerprint", () => {
  const counts = { success: 12, failed: 1, recent: { success: 0, failed: 0 } };
  const nowIso = "2026-12-28T12:00:00.000Z";
  const ago = (minutes: number) => new Date(Date.parse(nowIso) - minutes * 60_000).toISOString();
  const snapshot: UsageSnapshot = { ...pool(), gemini: { status: "available",
    accounts: { status: "read", readAt: nowIso, stale: false, rows: [
      { state: "active", pausedUntil: null, counts,
        fiveHour: { status: "available", percentUsed: 25, resetAt: "2026-12-28T17:00:00.000Z", measuredAt: nowIso, stale: false },
        weekly: { status: "available", percentUsed: 0, resetAt: null, measuredAt: nowIso, stale: false } },
      { state: "paused", pausedUntil: "2026-12-28T13:00:00.000Z", counts: null,
        fiveHour: { status: "available", percentUsed: 100, resetAt: "2026-12-28T13:00:00.000Z", measuredAt: ago(50), stale: true },
        weekly: { status: "available", percentUsed: 40, resetAt: "2027-01-01T18:00:00.000Z", measuredAt: ago(120), stale: true } },
      { state: "active", pausedUntil: null, counts: null,
        fiveHour: { status: "unavailable", reason: "refused" }, weekly: { status: "unavailable", reason: "stopped" } },
      { state: "active", pausedUntil: null, counts: null,
        fiveHour: { status: "unavailable", reason: "not-understood" }, weekly: { status: "unavailable", reason: "reading" } },
      { state: "sign-in-required", pausedUntil: null, counts: null,
        fiveHour: { status: "unavailable", reason: "not-asked" }, weekly: { status: "unavailable", reason: "not-asked" } },
    ] },
    keys: { status: "read", readAt: nowIso, stale: true, rows: [{ fingerprint: "a".repeat(64), state: "disabled", counts }] } } };
  assert.deepEqual(usageSummary(snapshot, Date.parse(nowIso), "UTC").split("\n").slice(2), [
    "Gemini: 3 of 5 accounts active, 0 of 1 keys active (old reading)",
    "  Gemini 1      5 hours 25%, resets 5:00 PM · week 0%",
    "  Gemini 2      paused until 1:00 PM · 5 hours 100%, resets 1:00 PM (50m old) · week 40%, resets Jan 1, 6:00 PM (2h old)",
    "  Gemini 3      5 hours Google refused the reading · week reading stopped",
    "  Gemini 4      5 hours not understood · week limits are being read",
    "  Gemini 5      needs a sign-in",
    "  Gemini key 1  turned off · 12 worked, 1 failed · old reading",
    "Times: GMT+00:00"]);
  const readingSnapshot: UsageSnapshot = { ...pool(), gemini: { status: "unavailable", reason: "reading", limitsReading: true } };
  assert.equal(usageSummary(readingSnapshot, Date.parse(nowIso), "UTC").split("\n")[2], "Gemini: limits are being read");
});

void test("the usage summary marks passed Google resets on both windows including at the exact reset time", () => {
  const nowIso = "2026-12-28T13:15:00.000Z";
  const snapshot: UsageSnapshot = { ...pool(), gemini: { status: "available",
    accounts: { status: "read", readAt: nowIso, stale: false, rows: [
      { state: "active", pausedUntil: null, counts: null,
        fiveHour: { status: "available", percentUsed: 100, resetAt: "2026-12-28T13:00:00.000Z", measuredAt: "2026-12-28T13:00:00.000Z", stale: true },
        weekly: { status: "available", percentUsed: 80, resetAt: nowIso, measuredAt: "2026-12-28T12:15:00.000Z", stale: true } },
    ] },
    keys: { status: "read", readAt: nowIso, stale: false, rows: [] } } };
  assert.equal(
    usageSummary(snapshot, Date.parse(nowIso), "UTC").split("\n")[3],
    "  Gemini 1  5 hours was 100%, reset since (15m old) · week was 80%, reset since (1h old)",
  );
  const paused: UsageSnapshot = { ...pool(), gemini: { status: "available",
    accounts: { status: "read", readAt: "2027-01-01T07:31:00.000Z", stale: false, rows: [
      { state: "paused", pausedUntil: "2027-01-03T00:23:00.000Z", counts: null },
      { state: "active", pausedUntil: null, counts: null },
    ] },
    keys: { status: "read", readAt: "2027-01-01T07:31:00.000Z", stale: false, rows: [] },
    pausedModels: [{ family: "neon", until: "2027-01-03T00:23:00.000Z" }, { family: "flash", until: "2027-01-01T07:00:00.000Z" }],
  } };
  assert.ok(usageSummary(paused, Date.parse("2027-01-01T07:31:00.000Z"), "America/New_York").split("\n").includes("  Neon paused until Jan 2, 7:23 PM"));
  assert.equal(usageSummary(paused, Date.parse("2027-01-01T07:31:00.000Z"), "America/New_York").includes("Flash paused"), false);
  const stalePaused: UsageSnapshot = { ...paused, gemini: { status: "available",
    accounts: { status: "read", readAt: "2027-01-01T07:31:00.000Z", stale: true, rows: [
      { state: "paused", pausedUntil: "2027-01-03T00:23:00.000Z", counts: null },
    ] },
    keys: { status: "read", readAt: "2027-01-01T07:31:00.000Z", stale: false, rows: [] },
    pausedModels: [{ family: "neon", until: "2027-01-03T00:23:00.000Z" }],
  } };
  assert.ok(usageSummary(stalePaused, Date.parse("2027-01-01T07:31:00.000Z"), "America/New_York").split("\n").includes("  Neon paused until Jan 2, 7:23 PM · old reading"));
});

void test("usage prints a Muse reading when the other providers are unconfigured", () => {
  const measuredAt = "2026-12-28T12:00:00.000Z";
  const snapshot: UsageSnapshot = { version: 2, evaluatedAt: measuredAt, nextFreshnessInMs: null,
    providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
    muse: { status: "available", measuredAt, fiveHour: { percentUsed: 5, resetAt: null }, weekly: "not-reported",
      stale: { fiveHour: false, weekly: false } },
  };
  assert.match(usageSummary(snapshot, Date.parse(measuredAt)), /^Muse Code: 5 hours 5% · week not reported$/mu);
});

void test("usage polls on one connection for Gemini limits, shows progress past 2s, keeps exit 0 on refused windows, and reports reply-over-cap", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-usage-limits-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const secret = randomBytes(32).toString("base64url");
  const protocols = machineSubprotocols(secret);
  const reading: UsageSnapshot = { version: 2, evaluatedAt: "2026-12-28T12:00:00.000Z", nextFreshnessInMs: null,
    providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
    gemini: { status: "unavailable", reason: "reading", limitsReading: true } };
  const refused: UsageSnapshot = { ...reading, gemini: { status: "available",
    accounts: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false, rows: [{
      state: "active", pausedUntil: null, counts: null,
      fiveHour: { status: "unavailable", reason: "refused" }, weekly: { status: "unavailable", reason: "stopped" },
    }] },
    keys: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false, rows: [] } } };
  let mode: "settle" | "timeout" | "over-cap" = "settle";
  let polls = 0;
  const seenLimits: (true | undefined)[] = [];
  const plane = await startFakePlane({ statuses: [], protocols, path: "/lane", usageReplies: (requestId, _version, limits) => {
    seenLimits.push(limits);
    polls += 1;
    if (mode === "over-cap") return [{ type: "error", requestId, code: "reply-over-cap", message: "Usage reply too large" }];
    return [{ type: "usage.snapshot", requestId, snapshot: JSON.stringify(mode === "settle" && polls >= 4 ? refused : reading) }];
  } });
  context.after(plane.close);
  const config = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: plane.endpoint.url });
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [config.connector!.uplink.credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }

  let clockMs = 0;
  const scheduled: { at: number; run: () => void }[] = [];
  const tickProgress = (nextMs: number) => {
    clockMs = nextMs;
    for (let index = 0; index < scheduled.length; index += 1) {
      if (scheduled[index]!.at <= clockMs) {
        const entry = scheduled.splice(index, 1)[0]!;
        index -= 1;
        entry.run();
      }
    }
  };
  const clock = { now: () => clockMs, wait: (milliseconds: number) => { tickProgress(clockMs + milliseconds); return Promise.resolve(); } };
  const progressClock = {
    now: () => clockMs,
    schedule: (callback: () => void, milliseconds: number) => {
      const entry = { at: clockMs + milliseconds, run: callback };
      scheduled.push(entry);
      return () => { const position = scheduled.indexOf(entry); if (position >= 0) scheduled.splice(position, 1); };
    },
  };
  const stdout: string[] = [], stderr: string[] = [], progressLines: string[] = [];
  const exit = await runUsageCommand([], {
    environment, print: line => stdout.push(line), warn: line => stderr.push(line),
    clock, progressClock, progress: { isTerminal: false, write: text => progressLines.push(text) },
  });
  assert.equal(exit, 0, "refused and stopped windows never fail cairn usage");
  assert.equal(polls, 4);
  assert.deepEqual(seenLimits, [true, true, true, true]);
  assert.match(stdout[0]!, /5 hours Google refused the reading · week reading stopped/u);
  assert.deepEqual(progressLines, ["cairn: Reading account usage (2s)\n"]);

  mode = "timeout";
  polls = 0;
  clockMs = 0;
  stdout.length = 0;
  assert.equal(await runUsageCommand(["--json"], { environment, print: line => stdout.push(line), warn: line => stderr.push(line), clock }), 0);
  assert.equal(polls, 20);
  assert.deepEqual(JSON.parse(stdout[0]!), reading);

  mode = "over-cap";
  stderr.length = 0;
  stdout.length = 0;
  assert.equal(await runUsageCommand([], { environment, print: line => stdout.push(line), warn: line => stderr.push(line), clock }), 1);
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, ["cairn: Usage reply too large"]);
});

void test("usage gives connecting its own 5s timeout and starts the 20s limits wait after connecting while still keeping the last good answer", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-usage-connect-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const secret = randomBytes(32).toString("base64url");
  const protocols = machineSubprotocols(secret);
  const reading: UsageSnapshot = { version: 2, evaluatedAt: "2026-12-28T12:00:00.000Z", nextFreshnessInMs: null,
    providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
    gemini: { status: "unavailable", reason: "reading", limitsReading: true } };
  const timeoutReason = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

  const silentPlane = await startFakePlane({ statuses: [], protocols, path: "/lane", silentHello: true });
  context.after(silentPlane.close);
  const silentConfig = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: silentPlane.endpoint.url });
  for (const [path, value] of [[resolveConfigFilePath(environment), silentConfig], [silentConfig.connector!.uplink.credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  const connectBudgets: number[] = [];
  const connectAbort = new AbortController();
  const silentStdout: string[] = [], silentStderr: string[] = [];
  const silentExit = await runUsageCommand([], {
    environment, print: line => silentStdout.push(line), warn: line => silentStderr.push(line),
    timeoutSignal: milliseconds => {
      connectBudgets.push(milliseconds);
      queueMicrotask(() => connectAbort.abort(timeoutReason()));
      return connectAbort.signal;
    },
  });
  assert.equal(silentExit, 1);
  assert.deepEqual(connectBudgets, [USAGE_REQUEST_DEADLINE_MS]);
  assert.deepEqual(silentStdout, []);
  assert.deepEqual(silentStderr, ["cairn: Could not read account usage"]);

  let polls = 0;
  const waitAbort = new AbortController();
  const waitBudgets: number[] = [];
  const livePlane = await startFakePlane({ statuses: [], protocols, path: "/lane", usageReplies: (requestId) => {
    polls += 1;
    if (polls === 2) {
      waitAbort.abort(timeoutReason());
      return [];
    }
    return [{ type: "usage.snapshot", requestId, snapshot: JSON.stringify(reading) }];
  } });
  context.after(livePlane.close);
  const liveConfig = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl: livePlane.endpoint.url });
  await writeFile(resolveConfigFilePath(environment), JSON.stringify(liveConfig), { mode: 0o600 });
  const liveStdout: string[] = [], liveStderr: string[] = [];
  let clockMs = 0;
  const liveExit = await runUsageCommand(["--json"], {
    environment, print: line => liveStdout.push(line), warn: line => liveStderr.push(line),
    clock: { now: () => clockMs, wait: milliseconds => { clockMs += milliseconds; return Promise.resolve(); } },
    timeoutSignal: milliseconds => {
      waitBudgets.push(milliseconds);
      return waitBudgets.length === 1 ? new AbortController().signal : waitAbort.signal;
    },
  });
  assert.equal(liveExit, 0);
  assert.deepEqual(waitBudgets, [USAGE_REQUEST_DEADLINE_MS, USAGE_LIMITS_WAIT_MS]);
  assert.deepEqual(JSON.parse(liveStdout[0]!), reading);
  assert.deepEqual(liveStderr, []);
});
