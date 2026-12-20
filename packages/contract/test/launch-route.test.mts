import assert from "node:assert/strict";
import test from "node:test";

import {
  checkAgentLaunchArgs,
} from "../src/index.ts";
import { parseConnectorFrame } from "../src/fleet.ts";

// Written by hand, never derived from the allowlist table: every pair it must accept, per kind.
const expectedAcceptedPairs = new Map<string, ReadonlyArray<readonly [string, string]>>([
  ["claude", []],
  ["muse", []], ["gemini", []],
  ["codex", [
    ["--sandbox", "read-only"],
    ["--sandbox", "workspace-write"],
    ["-s", "read-only"],
    ["-s", "workspace-write"],
    ["-a", "on-request"],
    ["-a", "never"],
    ["--ask-for-approval", "on-request"],
    ["--ask-for-approval", "never"],
  ]],
]);

const candidateOptions = ["--sandbox", "-s", "-a", "--ask-for-approval", "--model", "-m", "-c", "--settings"];
const candidateValues = [
  "read-only", "workspace-write", "danger-full-access", "on-request", "never", "untrusted", "on-failure", "",
];

void test("the launch arg allowlist accepts exactly the hand-written pairs for each kind, and nothing else", () => {
  for (const kind of ["claude", "codex", "muse", "gemini"]) {
    const expected = expectedAcceptedPairs.get(kind) ?? [];
    for (const option of candidateOptions) {
      for (const value of candidateValues) {
        const shouldAccept = expected.some(([expectedOption, expectedValue]) =>
          expectedOption === option && expectedValue === value);
        assert.equal(
          checkAgentLaunchArgs(kind, [option, value]).accepted,
          shouldAccept,
          `${kind} ${option} ${value}`,
        );
      }
    }
  }
});

void test("empty launch args are accepted for every kind", () => {
  assert.equal(checkAgentLaunchArgs("claude", []).accepted, true);
  assert.equal(checkAgentLaunchArgs("codex", []).accepted, true);
});

void test("the spawn smoke's codex args pass the allowlist", () => {
  assert.equal(checkAgentLaunchArgs("codex", ["--sandbox", "read-only", "-a", "never"]).accepted, true);
});

const refusedCodexArgs: ReadonlyArray<readonly string[]> = [
  ["--"],
  ["--sandbox"],
  ["--sandbox", "read-only", "-a"],
  ["resume"],
  ["resume", "--last"],
  ["--json"],
  ["--sandbox=read-only"],
  ["--settings", "/tmp/route.json"],
  ["--settings=/tmp/route.json"],
  ["--setting-sources", "user"],
  ["-p", "probe"],
  ["-pprobe"],
  ["-p=probe"],
  ["--profile", "probe"],
  ["--profile=probe"],
  ["-c", "model_provider=\"openai\""],
  ["-cmodel_provider=openai"],
  ["--config", "model_provider=openai"],
  ["--config=model_provider=openai"],
  ["-c", "model_providers.codex-lb.base_url=\"http://127.0.0.1:9\""],
  ["-c", "profile=\"probe\""],
  ["--oss"],
  ["--local-provider", "ollama"],
  ["--local-provider=ollama"],
  ["--sandbox", "read-only", "--", "-c", "model_provider=openai"],
];

void test("every routing spelling, a bare subcommand, an end-of-options marker and a valueless option are refused", () => {
  for (const args of refusedCodexArgs) {
    const check = checkAgentLaunchArgs("codex", args);
    assert.equal(check.accepted, false, args.join(" "));
    assert.equal(checkAgentLaunchArgs("claude", args).accepted, false, `claude ${args.join(" ")}`);
  }
});

function helloWith(fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.hello",
    protocolVersion: 9,
    forkCommit: "commit-a",
    daemonProtocolVersion: 20,
    ...fields,
  });
}

function heartbeatWith(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: "connector.heartbeat", nonce: "7", sentAtMilliseconds: 10, ...fields });
}

void test("a hello carries each CLI's route and the key baseline", () => {
  const frame = parseConnectorFrame(helloWith({
    launchRoutes: {
      claude: { route: "configured", label: "TeamClaude MITM" },
      codex: { route: "unusable", reason: "bad-provider-name" },
    },
    launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 1500 },
  }));
  assert.equal(frame.type, "connector.hello");
  assert.deepEqual(frame.type === "connector.hello" ? frame.launchRoutes : null, {
    claude: { route: "configured", label: "TeamClaude MITM" },
    codex: { route: "unusable", reason: "bad-provider-name" },
  });
  assert.deepEqual(frame.type === "connector.hello" ? frame.launchEnvironment : null, {
    anthropicApiKey: { status: "present" },
    observedAgeMilliseconds: 1500,
  });
});

void test("an unreadable route entry is dropped and reported, and never refuses the hello", () => {
  const dropped: string[] = [];
  const frame = parseConnectorFrame(helloWith({
    launchRoutes: {
      claude: { route: "configured", label: "bad/label" },
      codex: { route: "none" },
      zed: { route: "none" },
    },
    launchEnvironment: { anthropicApiKey: { status: "maybe" } },
  }), { onLaunchStatusDropped: (entries) => dropped.push(...entries) });
  assert.deepEqual(frame.type === "connector.hello" ? frame.launchRoutes : null, { codex: { route: "none" } });
  assert.equal(frame.type === "connector.hello" && "launchEnvironment" in frame, false);
  assert.deepEqual(dropped.sort(), [
    "launchEnvironment: no readable anthropicApiKey status",
    "launchRoutes.claude: a configured route without a readable label",
    "launchRoutes.zed: unknown agent kind",
  ]);
});

void test("a could-not-check baseline keeps its reason and needs no age", () => {
  const frame = parseConnectorFrame(helloWith({
    launchEnvironment: { anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } },
  }));
  assert.deepEqual(frame.type === "connector.hello" ? frame.launchEnvironment : null, {
    anthropicApiKey: { status: "could-not-check", reason: "probe-pending" },
  });
});

void test("a heartbeat carries the gateway key report, and drops a malformed one without refusing", () => {
  const print = "0".repeat(63) + "1";
  for (const gatewayKey of [{ state: "present", fingerprint: print }, { state: "missing" }, { state: "unsafe" }]) {
    const frame = parseConnectorFrame(heartbeatWith({ gatewayKey }));
    assert.deepEqual(frame, { type: "connector.heartbeat", nonce: "7", sentAtMilliseconds: 10, gatewayKey });
  }
  for (const gatewayKey of ["fixture-key:0001:placeholder", { state: "present" }, { state: "rejected" }]) {
    const dropped: string[] = [];
    const malformed = parseConnectorFrame(heartbeatWith({ gatewayKey }), {
      onLaunchStatusDropped: (fields) => dropped.push(...fields),
    });
    assert.deepEqual(malformed, { type: "connector.heartbeat", nonce: "7", sentAtMilliseconds: 10 });
    assert.deepEqual(dropped, ["gatewayKey: invalid key state"]);
  }
});

void test("a heartbeat carries the routes and the baseline, and drops a malformed one without refusing", () => {
  const carried = parseConnectorFrame(heartbeatWith({
    launchRoutes: { claude: { route: "unusable", reason: "route-target-missing" } },
    launchEnvironment: { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 0 },
  }));
  assert.deepEqual(carried, {
    type: "connector.heartbeat",
    nonce: "7",
    sentAtMilliseconds: 10,
    launchRoutes: { claude: { route: "unusable", reason: "route-target-missing" } },
    launchEnvironment: { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 0 },
  });
  const malformed = parseConnectorFrame(heartbeatWith({
    launchRoutes: "claude",
    launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: -1 },
  }));
  assert.deepEqual(malformed, { type: "connector.heartbeat", nonce: "7", sentAtMilliseconds: 10 });
});
