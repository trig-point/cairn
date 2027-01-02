import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { GITHUB_MERGE_DEADLINE_ENV, GITHUB_MERGE_TIMEOUT_EXIT, GITHUB_WEB_ORIGIN, MAY_MERGE_RULE_VERSION, type ErrorMessage, type MergeCheckAnswer } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { LANE_UPLINK_PATH, machineSubprotocols } from "@cairn/contract/fleet";
import { buildHostInstallConfig, buildInstallConfig } from "@cairn/contract/install-config";
import { laneGitHubCli } from "@cairn/connector";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { runPullRequestCommand } from "../src/pull-request-merge.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { REMOTE_NODE, startFakePlane } from "./support/setup-plane.mts";

const head = "a".repeat(40);
const sha = "b".repeat(40);
const title = "Change the relay";
const reason = { kind: "future-reason", missing: "A future condition", owner: "orchestrator" } as const;
const verdict: Extract<MergeCheckAnswer, { kind: "reading" }> = {
  kind: "reading", repository: "acme/app", repositoryId: 654, pr: 42,
  state: "OPEN", headSha: head, targetBranch: "main", stops: "on", enforcementSource: "github-rule",
  baseTip: sha, titleBodyDigest: createHash("sha256").update(JSON.stringify([title, ""])).digest("hex"),
  designDecision: "none", mayMerge: { answer: "may-merge", ruleVersion: 99, factsAt: new Date().toISOString(), reasons: [] },
  rawReasons: [{ ...reason, missing: "Lifted condition" }],
};
const waiting: typeof verdict.mayMerge = { ...verdict.mayMerge, answer: "waits", reasons: [reason] };
const matching = { state: "open", title, body: null, head: { sha: head }, base: { ref: "main", sha, repo: { id: 654 } } };
const http = (status: number, body: unknown) => ({ code: status >= 400 ? 1 : 0, stdout: `HTTP/2.0 ${status}\r\n\r\n${JSON.stringify(body)}` });
const get = http(200, matching);
const merged = http(200, { merged: true, sha });
const bounds = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

function readResult(out: string[]) {
  assert.equal(out.length, 1);
  const result: unknown = JSON.parse(out[0]!);
  assert.ok(typeof result === "object" && result !== null && "outcome" in result && "message" in result && "reasons" in result);
  return result;
}

async function fixture(context: TestContext, hosted = false) {
  const root = await privateTempDirectory(join(tmpdir(), "cai-merge-"));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
    GH_TOKEN: "fixture", GITHUB_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings" };
  const secret = randomBytes(32).toString("base64url");
  const nodeId = hosted ? "standalone" : REMOTE_NODE;
  let answer: MergeCheckAnswer = verdict;
  let hostErrorCode: ErrorMessage["code"] | undefined;
  const calls: string[] = [];
  const plane = await startFakePlane({ statuses: [], path: LANE_UPLINK_PATH, protocols: machineSubprotocols(secret),
    trackedWorkReplies: message => {
      if (message.type !== "tracked-work.pull-request.merge-check") return assert.fail(message.type);
      assert.deepEqual({ repository: message.repository, number: message.number, headSha: message.headSha }, { repository: "acme/app", number: 42, headSha: head });
      calls.push("ledger");
      return hostErrorCode === undefined
        ? [{ type: "tracked-work.pull-request.merge-check.result", requestId: message.requestId, answer }]
        : [{ type: "error", code: hostErrorCode, message: "Too many reads", requestId: message.requestId }];
    },
  });
  let closed = false;
  async function close() { if (!closed) { closed = true; await plane.close(); } }
  context.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  const url = new URL(plane.endpoint.url);
  const config = hosted ? buildHostInstallConfig({
    hostMode: "local", nodeId, environment, repositoryRoot: root, reviewResearchHostNodeId: nodeId,
    nodeProgram: process.execPath, connectorLabel: "test", ports: { sidecar: 8765, uplink: Number(url.port) },
  }) : buildInstallConfig({ role: "member", nodeId, environment, uplinkUrl: url.href });
  const connector = config.connector!;
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [connector.uplink.credentialPath, { nodeId, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  return {
    close,
    async run(this: void, next: MergeCheckAnswer, options: { get?: typeof get; put?: typeof merged | Error; age?: number;
      readAge?: number; debug?: string; args?: string[]; plain?: boolean; method?: string; hostErrorCode?: ErrorMessage["code"] } = {}) {
      answer = next;
      hostErrorCode = options.hostErrorCode;
      calls.length = 0;
      const out: string[] = [], err: string[] = [];
      const code = await runPullRequestCommand(options.args ?? ["merge", "Acme/App", "42", head, ...(options.plain ? [] : ["--json"]),
        ...(options.method === undefined ? [] : ["--method", options.method])],
      { environment: { ...environment, NODE_DEBUG: options.debug }, print: line => out.push(line), warn: line => err.push(line) },
      { now: () => BigInt((calls.includes("ledger") ? options.readAge ?? 0 : 0) +
        (calls.includes("GET") ? options.age ?? 0 : 0)) * 1_000_000n, gh: (executable, args, env) => {
        assert.equal(executable, laneGitHubCli(connector.paths.stateRoot));
        assert.equal(env.CAIRN_GITHUB_REPO, "acme/app");
        assert.equal(env.GH_PROMPT_DISABLED, "1");
        assert.equal(env.GH_TOKEN, undefined);
        assert.equal(env.GITHUB_TOKEN, undefined);
        assert.equal(env.NODE_OPTIONS, undefined);
        assert.equal(env[GITHUB_MERGE_DEADLINE_ENV], String(BigInt((options.readAge ?? 0) + 30_000) * 1_000_000n));
        if (args[3] === "GET") {
          calls.push("GET");
          assert.deepEqual(args, ["api", "--include", "--method", "GET", "/repos/acme/app/pulls/42"]);
          return Promise.resolve(options.get ?? get);
        }
        calls.push("PUT");
        assert.deepEqual(args, ["api", "--include", "--method", "PUT", "/repos/acme/app/pulls/42/merge",
          "-f", `sha=${head}`, "-f", `merge_method=${options.method ?? "squash"}`]);
        return options.put instanceof Error ? Promise.reject(options.put) : Promise.resolve(options.put ?? merged);
      } });
      return { code, out, err, calls: [...calls], result: options.plain || out.length === 0 ? undefined : readResult(out) };
    },
  };
}

void test("merge reads the ledger first on a standalone host and an admitted member", bounds, async context => {
  for (const hosted of [true, false]) {
    const { run } = await fixture(context, hosted);
    const result = await run(verdict, { method: "rebase", readAge: 8_000 });
    assert.deepEqual(result.calls, ["ledger", "GET", "PUT"]);
    assert.equal(result.code, 0);
    assert.deepEqual(result.result, { outcome: "merged", sha, message: "Merged", reasons: [], stops: "on" });
  }
  const { run } = await fixture(context);
  const debug = await run(verdict, { debug: "*" });
  assert.equal(debug.code, 1);
  assert.deepEqual(debug.calls, ["ledger"]);
});

void test("merge enforces stops and reports effective watch reasons across rule versions", bounds, async context => {
  const { run } = await fixture(context);
  const stopped = await run({ ...verdict, mayMerge: { ...waiting } });
  assert.equal(stopped.code, 1);
  assert.deepEqual(stopped.calls, ["ledger"]);
  assert.deepEqual(stopped.result?.reasons, [reason]);
  const watch: MergeCheckAnswer = { ...verdict, stops: "off", mayMerge: { ...waiting } };
  const watched = await run(watch, { plain: true });
  assert.equal(watched.code, 0);
  assert.match(watched.out.join("\n"), /Would have stopped[\s\S]*future-reason[\s\S]*A future condition/u);
  assert.doesNotMatch(watched.out.join("\n"), /Lifted condition/u);
  const blocker = { ...reason, kind: "design-decision", decisionId: "relay", decisionWords: "Use the relay", decisionDate: "2026-12-29",
    line: "Changed to direct\u001b[31m", evidenceHash: "proof" };
  const stoppedByDecision = await run({ ...watch, designDecision: "blocking", mayMerge: { ...waiting, reasons: [blocker] } }, { plain: true });
  assert.deepEqual([stoppedByDecision.code, stoppedByDecision.calls], [1, ["ledger"]]);
  assert.match(stoppedByDecision.err.join("\n"), /A design decision stops this merge[\s\S]*2026-12-29[\s\S]*Use the relay[\s\S]*Changed to direct\\u001b\[31m[\s\S]*Change the work, bring the pivot to the operator, or lift the stop on Stops/u);
  const cause = "Decision store unavailable";
  const unread = await run({ ...watch, designDecision: "not-read", mayMerge: { ...waiting,
    reasons: [{ ...reason, kind: "design-decision-not-read", missing: cause, cause }] } });
  assert.deepEqual([unread.code, unread.calls, unread.result?.message], [1, ["ledger"], cause]);
  const withDetails = { ...watch, designDecisionExcludedFiles: ["lock\u001b[31m"], designDecisionAdvisories: ["Could not verify receipt\u009b"] };
  const plain = await run(withDetails, { plain: true });
  assert.equal(plain.code, 0);
  assert.match(plain.out.join("\n"), /Excluded from design decision review: lock\\u001b\[31m[\s\S]*Could not verify receipt\\u009b/u);
  assert.deepEqual((await run(withDetails)).result, { ...watched.result, outcome: "merged", sha, message: "Merged", reasons: [reason],
    stops: "off", designDecisionExcludedFiles: ["lock\\u001b[31m"], designDecisionAdvisories: ["Could not verify receipt\\u009b"] });
});

void test("merge refuses a placeholder host verdict with Stops off", bounds, async context => {
  const { run } = await fixture(context);
  const result = await run({ ...verdict, stops: "off", mayMerge: { ...verdict.mayMerge, ruleVersion: MAY_MERGE_RULE_VERSION - 1 } });
  assert.deepEqual([result.code, result.calls], [1, ["ledger"]]);
});

void test("merge refuses invalid or missing ledger evidence before calling gh", bounds, async context => {
  const { run, close } = await fixture(context);
  const ownLine = "Ledger can't be read, merges wait";
  for (const [answer, expected] of [
    [{ kind: "not-read", reason: "Unavailable" }, `${ownLine}\nUnavailable`],
    [{ kind: "repository-not-connected" }, `${ownLine}\nRepository is not connected`],
    [{ ...verdict, headSha: sha }, ownLine],
    [{ ...verdict, stops: "not-read" }, ownLine],
    [{ ...verdict, baseTip: undefined }, ownLine],
    [{ ...verdict, titleBodyDigest: undefined }, ownLine],
  ] satisfies readonly (readonly [MergeCheckAnswer, string])[]) {
    const result = await run(answer);
    assert.equal(result.code, 1);
    assert.equal(result.result?.message, expected);
    assert.deepEqual(result.calls, ["ledger"]);
  }
  await close();
  const down = await run(verdict);
  assert.equal(down.code, 1);
  assert.match(String(down.result?.message), /^Ledger can't be read, merges wait\n./su);
  assert.deepEqual(down.calls, []);
});

void test("merge prints the host reason after its own line in text with control characters escaped", bounds, async context => {
  const { run } = await fixture(context);
  const result = await run({ kind: "not-read", reason: "Host said \u001b[31m loudly\nsecond line" }, { plain: true });
  assert.equal(result.code, 1);
  assert.deepEqual(result.calls, ["ledger"]);
  assert.equal(result.err[0], "Ledger can't be read, merges wait");
  assert.match(result.err[1] ?? "", /Host said \\u001b\[31m loudly/u);
  assert.equal(result.err[2], "second line");
  assert.ok(!result.err.join("\n").includes("\u001b"));
});

void test("merge refuses a changed or expired pull request before PUT", bounds, async context => {
  const { run } = await fixture(context);
  for (const body of [{ ...matching, head: { sha } }, { ...matching, state: "closed" },
    { ...matching, base: { ...matching.base, ref: "other" } }, { ...matching, base: { ...matching.base, repo: { id: 655 } } }]) {
    const result = await run(verdict, { get: http(200, body) });
    assert.equal(result.code, 1);
    assert.deepEqual(result.calls, ["ledger", "GET"]);
  }
  for (const body of [{ ...matching, title: "Edited" }, { ...matching, body: "Edited" }, { ...matching, base: { ...matching.base, sha: head } }]) {
    const drift = await run(verdict, { get: http(200, body) });
    assert.deepEqual([drift.code, drift.calls, drift.result?.message], [1, ["ledger", "GET"], "Pull request head, base, repository or state changed"]);
  }
  const expired = await run(verdict, { age: 30_000 });
  assert.equal(expired.code, 1);
  assert.deepEqual(expired.calls, ["ledger", "GET"]);
});

void test("merge separates definite refusals from unread or uncertain GitHub outcomes", bounds, async context => {
  const { run } = await fixture(context);
  for (const status of [405, 409, 422]) {
    const result = await run(verdict, { put: http(status, {}) });
    assert.equal(result.code, 1);
    assert.deepEqual(result.result, { outcome: "refused", sha: null, message: `GitHub refused the merge (HTTP ${status})`, reasons: [], stops: "on" });
  }
  for (const status of [408, 429, 503]) {
    const failedGet = await run(verdict, { get: http(status, {}) });
    assert.equal(failedGet.code, 2);
    assert.deepEqual(failedGet.calls, ["ledger", "GET"]);
  }
  for (const put of [new Error("timeout"), http(408, {}), http(429, {}), http(503, {}), http(200, { merged: true }), http(200, { merged: false, sha }),
    { ...http(409, {}), code: GITHUB_MERGE_TIMEOUT_EXIT },
    { code: 0, stdout: "HTTP/2.0 200 OK\n\ninvalid" }]) {
    const result = await run(verdict, { put });
    assert.equal(result.code, 2);
    assert.ok(result.result);
    assert.equal(result.result.outcome, "unknown");
    assert.deepEqual(Object.keys(result.result).sort(), ["message", "outcome", "reasons", "sha", "stops"]);
  }
});

void test("merge rejects invalid operands and options before any connection", bounds, async context => {
  const { run } = await fixture(context);
  for (const args of [["merge"], ["merge", "acme/app", "0", head], ["merge", "acme/app", "1e2", head],
    ["merge", `${GITHUB_WEB_ORIGIN}/acme/app`, "42", head], ["merge", "acme/app", "42", head.toUpperCase()],
    ["merge", "acme/app", "42", head, "--method", "unknown"], ["merge", "acme/app", "42", head, "--delete-branch"]]) {
    const result = await run(verdict, { args });
    assert.equal(result.code, 64);
    assert.deepEqual(result.calls, []);
  }
  const json = await run(verdict, { args: ["merge", "--json"] });
  assert.equal(json.code, 64);
  assert.equal(json.result?.outcome, "refused");
  assert.match(String(json.result?.message), /^Usage:/u);
});

void test("merge prints the host words when the host answers with an error", bounds, async context => {
  const { run } = await fixture(context);
  const ownLine = "Ledger can't be read, merges wait";
  const busy = await run(verdict, { hostErrorCode: "too-soon" });
  assert.deepEqual([busy.code, busy.calls, busy.result?.message], [1, ["ledger"], `${ownLine}\nHost is busy`]);
  const limited = await run(verdict, { hostErrorCode: "forbidden-origin" });
  assert.deepEqual([limited.code, limited.result?.message], [1, `${ownLine}\nHost answered forbidden-origin`]);
});

void test("merge says plain words when the connection to the host breaks", bounds, async context => {
  const { run, close } = await fixture(context);
  await close();
  const broken = await run(verdict);
  assert.equal(broken.code, 1);
  assert.equal(broken.result?.message, "Ledger can't be read, merges wait\nCannot reach the host");
  assert.deepEqual(broken.calls, []);
});
