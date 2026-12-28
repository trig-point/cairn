import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols, usageSummary, type UsageSnapshot } from "@cairn/contract/fleet";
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
  for (const [args, input, exit, output] of [[[], clean, 0, "No shared accounts in use"], [["--json"], partial, 0, partial], [["--json"], signedOut, 0, signedOut], [[], degraded, 2, "Claude: old reading\nCodex: no shared accounts in use\nGemini: no shared accounts in use"], [["--json"], degraded, 2, degraded],
    [["--json", "--json"], null, 64, undefined], [[], { ...clean, private: secret }, 1, undefined], [[], null, 1, undefined]] as const) {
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

const geminiRead = (...accounts: { state: "active"; pausedUntil: null; counts: null }[]): Pick<UsageSnapshot, "gemini"> => ({ gemini: { status: "available",
  accounts: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false, rows: accounts },
  keys: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false, rows: [] } } });
const weekOnlyLines = [
  "Claude: 1 of 1 accounts can take requests. Week used: 23%. First week resets: Jan 3, 7:12 PM",
  "  Claude 1  5 hours not reported · week 23%, resets Jan 3, 7:12 PM"] as const;

void test("the usage summary counts the accounts that can take requests and gives one time", () => {
  for (const [name, accounts, lines, gemini, geminiLines] of [
    ["one of three full", [work, spare, weekOnly], [
      "Claude: 2 of 3 accounts can take requests. Week used: 23% to 66%. Next one free: 2:10 PM",
      "  work      5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  5 hours 48%, resets 4:00 PM · week 56%, resets 9:00 PM",
      "  Claude 3  5 hours not reported · week 23%, resets Jan 3, 7:12 PM"]],
    ["all full", [work, account(null, used(100, "2026-12-28T13:00:00.000Z"), used(100, "2027-01-02T08:00:00.000Z"))], [
      "Claude: 0 of 2 accounts can take requests. Week used: 66% to 100%. Next one free: 2:10 PM",
      "  work      5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  5 hours 100%, resets 1:00 PM · week 100%, resets Jan 2, 8:00 AM"]],
    ["all full, one with no reset", [work, account(null, used(100), used(40))], [
      "Claude: 0 of 2 accounts can take requests. Week used: 40% to 66%.",
      "  work      5 hours 100%, resets 2:10 PM · week 66%, resets Jan 1, 6:00 PM",
      "  Claude 2  5 hours 100% · week 40%"]],
    ["missing and old readings", [weekOnly, account(null, unread, unread), account(null, used(3), used(99, null, true))], [
      "Claude: 1 of 3 accounts can take requests. 2 not known. Week used: 23%. First week resets: Jan 3, 7:12 PM",
      "  Claude 1  5 hours not reported · week 23%, resets Jan 3, 7:12 PM",
      "  Claude 2  5 hours not reported · week not read",
      "  Claude 3  5 hours 3% · week old reading"]],
    ["turned off and signed out", [weekOnly, account(null, unread, unread, "off"), account("spare", unread, unread, "sign-in-required")], [
      "Claude: 1 of 1 accounts can take requests. Week used: 23%. First week resets: Jan 3, 7:12 PM",
      "  Claude 1  5 hours not reported · week 23%, resets Jan 3, 7:12 PM",
      "  Claude 2  turned off",
      "  spare     needs a sign-in"]],
    ["Gemini with no keys", [weekOnly], weekOnlyLines, geminiRead({ state: "active", pausedUntil: null, counts: null }),
      ["Gemini: 1 of 1 accounts active", "  Gemini 1  active · requests not read"]],
    ["Gemini with no accounts or keys", [weekOnly], weekOnlyLines, geminiRead(), ["Gemini: no accounts or keys"]],
  ] as const) {
    assert.deepEqual(usageSummary({ ...pool(...accounts), ...gemini }, Date.parse("2026-12-28T12:00:00.000Z"), "UTC").split("\n"),
      [...lines, "Codex: no shared accounts in use", ...geminiLines ?? ["Gemini: no shared accounts in use"]], name);
  }
});

void test("the usage summary lists each Gemini account and key without its fingerprint", () => {
  const counts = { success: 12, failed: 1, recent: { success: 0, failed: 0 } };
  const snapshot: UsageSnapshot = { ...pool(), gemini: { status: "available",
    accounts: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: false,
      rows: [{ state: "active", pausedUntil: null, counts }, { state: "paused", pausedUntil: "2026-12-28T13:00:00.000Z", counts: null }] },
    keys: { status: "read", readAt: "2026-12-28T12:00:00.000Z", stale: true, rows: [{ fingerprint: "a".repeat(64), state: "disabled", counts }] } } };
  assert.deepEqual(usageSummary(snapshot, Date.parse("2026-12-28T12:00:00.000Z"), "UTC").split("\n").slice(2), [
    "Gemini: 1 of 2 accounts active, 0 of 1 keys active (old reading)",
    "  Gemini 1      active · 12 worked, 1 failed",
    "  Gemini 2      paused until 1:00 PM · requests not read",
    "  Gemini key 1  turned off · 12 worked, 1 failed · old reading"]);
});
