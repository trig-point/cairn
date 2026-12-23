import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { machineSubprotocols, type UsageSnapshot } from "@cairn/contract/fleet";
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
  for (const [args, input, exit, output] of [[[], clean, 0, clean], [["--json"], partial, 0, partial], [["--json"], signedOut, 0, signedOut], [[], degraded, 2, degraded],
    [["--json", "--json"], null, 64, undefined], [[], { ...clean, private: secret }, 1, undefined], [[], null, 1, undefined]] as const) {
    payload = input;
    const stdout: string[] = [], stderr: string[] = [];
    const requests = plane.received.length;
    assert.equal(await runUsageCommand(args, { environment, print: line => stdout.push(line), warn: line => stderr.push(line) }), exit);
    assert.deepEqual(stdout.map(line => JSON.parse(line) as unknown), output === undefined ? [] : [output]);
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
