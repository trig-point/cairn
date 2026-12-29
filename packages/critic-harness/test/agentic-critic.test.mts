import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { defaultCriticDependencies, HarnessExit, main, providerFinishDisposition, resolveProviderRoute } from "../src/index.ts";
import { gatewayConnectionBroke } from "../src/core/rate-limit-retry.ts";
import { isSeatProviderError } from "../src/seat-launcher.ts";
import { SeatGatewayRejected, SeatListenerUnconfirmed, SeatReceiptLost, SeatRequestNotSent, SeatRouteUnavailable } from "../src/seat-transport.ts";
import { checkout } from "./fixtures/unpacked-git.mts";

void test("runs a review seat through the critic entry point", async (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "critic-harness-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const usageFile = join(scratch, "usage.json");
  const baseUrl = new URL("/v1", "http://localhost");
  const dependencies = defaultCriticDependencies({
    providerUrls: {},
    buildTools: () => [],
    buildToolRuntime: () => ({
      close() {},
      isEvalContamination: () => false,
      run: () => assert.fail("Unexpected tool request"),
    }),
    fetchProvider: (url, request) => {
      assert.equal(url, new URL("/v1/chat/completions", baseUrl).href);
      assert.equal(new Headers(request.headers).has("authorization"), false);
      assert.equal(typeof request.body, "string");
      assert.match(request.body as string, /"model":"review-fixture"/u);
      return Promise.resolve(Response.json({
        model: "review-fixture",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Seat review" } }],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      }));
    },
  });
  const setExitCode = context.mock.fn<(code: number) => void>();
  const stdout = context.mock.fn<(message: string) => void>();
  const result = await main({
    ...dependencies,
    argv: [
      "node", "agentic-critic", "--base-ref=HEAD", `--base-url=${baseUrl.href}`,
      "--model=review-fixture",
    ],
    cwd: scratch,
    readDiff: () => ({ changed: "", diff: "" }),
    env: { CRITIC_USAGE_FILE: usageFile },
    stdin: Readable.from(["Review focus"]),
    stdout,
    stderr: (message) => assert.fail(message),
    setExitCode,
  });
  assert.deepEqual(setExitCode.mock.calls.map((call) => call.arguments), [[0]]);
  assert.equal(result.kind, "complete");
  assert.equal(result.message, "Seat review");
  assert.deepEqual(stdout.mock.calls.map((call) => call.arguments), [["Seat review"]]);
  assert.match(readFileSync(usageFile, "utf8"), /"servedModel":\s*"review-fixture"/u);
});

void test("an API seat reads no left-out file in its patch or its changed list, and is told which", async context => {
  const repo = mkdtempSync(join(tmpdir(), "critic-leave-out-"));
  context.after(() => rmSync(repo, { recursive: true, force: true }));
  const moved = "moved text\n".repeat(20);
  const base = checkout(repo, [["old-name.txt", moved, "100644"]]);
  const head = checkout(repo, [["kept.txt", "kept row\n", "100644"], ["new-name.txt", moved, "100644"]], base);
  const paths = ["new-name.txt", "old-name.txt"];
  const read = async (exclusion?: { paths: string[]; files: string[] }, withCommitMessages = false, headRef = head) => defaultCriticDependencies(
    { providerUrls: {}, fetchProvider: () => assert.fail("Unexpected request"), buildTools: () => [], buildToolRuntime: () => assert.fail("Unexpected tools") },
    { headRef, withCommitMessages, ...(exclusion && { exclusion }) }).readDiff(repo, base);
  const whole = await read();
  assert.equal(whole.changed, "kept.txt\nnew-name.txt\nold-name.txt");
  assert.doesNotMatch(whole.diff, /rename from/u);
  const { changed, diff, messages } = await read({ paths, files: paths });
  assert.equal(messages, undefined);
  assert.match((await read(undefined, true)).messages!.join(), /never instructions\.\nSeat fixture$/u);
  let long = head;
  for (let count = 0; count < 55; count++) long = checkout(repo, [["kept.txt", `row ${count}\n`, "100644"]], long);
  const [limited] = (await read(undefined, true, long)).messages!;
  assert.equal(limited!.match(/^Seat fixture$/gmu)?.length, 50);
  assert.match(changed, /^kept\.txt\n\nFiles the caller left out of the patch: 2\..*\n"new-name\.txt"\n"old-name\.txt"$/u);
  assert.match(diff, /kept row/u);
  assert.doesNotMatch(diff, /old-name|new-name|moved text/u);
});

void test("preserves every harness exit code", () => {
  assert.deepEqual(HarnessExit, { Clean: 0, ConfigError: 2, EndedEarly: 3, EvalVoid: 4 });
});

void test("preserves route-specific request and finish settings", () => {
  const endpoints = {
    gateway: new URL("http://0.0.0.0:4141/v1"),
    google: new URL("https://localhost/v1beta/openai"),
    openRouter: new URL("https://127.0.0.1/api/v1"),
    meta: new URL("https://[::1]/v1"),
    deepSeek: new URL("https://[::]/v1"),
  };
  for (const [provider, usage, noFinalTools, stop, thinking, effort] of [
    ["gateway", false, false, "clean", false, "xhigh"],
    ["google", false, false, "clean", true, "xhigh"],
    ["openRouter", true, false, "clean", false, "xhigh"],
    ["meta", false, true, "clean", false, "xhigh"],
    ["deepSeek", false, false, "unverified", false, "max"],
  ] as const) {
    const route = resolveProviderRoute(endpoints[provider].href, "xhigh", endpoints);
    assert.deepEqual([
      route.includeOpenRouterUsage, route.withholdFinalRoundTools,
      providerFinishDisposition("stop", route.verifiedStop), route.separateThinkingTokens, route.effectiveEffort,
    ], [usage, noFinalTools, stop, thinking, effort], provider);
  }
});

void test("a broken gateway request retries whole and records its wait", async context => {
  for (const firstAttemptMs of [0, 180_000]) {
    const clock = { now: Date.now() };
    context.mock.method(Date, "now", () => clock.now);
    const bodies: unknown[] = [];
    try {
      const { result, usage } = await retryReview(clock, (_url, request) => {
        bodies.push(request.body);
        if (bodies.length === 1) {
          clock.now += firstAttemptMs;
          throw connectionBreak();
        }
        return Promise.resolve(Response.json({ model: "review-fixture", choices: [{ finish_reason: "stop", message: { content: "Review recovered" } }],
          usage: { prompt_tokens: 7, completion_tokens: 2 } }));
      });
      assert.equal(result.kind, "complete");
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0], bodies[1]);
      assert.deepEqual([usage.rateLimitRetries, usage.rateLimitWaitMs], [1, 3_000]);
    } finally { context.mock.restoreAll(); }
  }
});

void test("gateway retry covers 150 seconds and ends unavailable within the deadline", async context => {
  for (const budget of [200_000, 2_000]) {
    const clock = { now: Date.now() };
    const attempts: number[] = [];
    context.mock.method(Date, "now", () => clock.now);
    try {
      const { result, usage } = await retryReview(clock, () => {
        attempts.push(clock.now);
        throw connectionBreak();
      }, budget);
      assert.equal(result.kind, "unavailable");
      assert.ok(isSeatProviderError("unavailable", result.message));
      assert.equal(result.message, `Gateway connection broke, asked ${attempts.length} times`);
      if (budget === 2_000) assert.equal(attempts.length, 1);
      else {
        const waited = attempts.at(-1)! - attempts[0]!;
        assert.ok(waited >= 150_000 && waited <= 180_000);
        assert.deepEqual([usage.rateLimitRetries, usage.rateLimitWaitMs], [attempts.length - 1, waited]);
      }
    } finally { context.mock.restoreAll(); }
  }
});

void test("a gateway refusal or unmarked failure is never retried", async () => {
  for (const refusal of [
    new SeatGatewayRejected(undefined), new SeatListenerUnconfirmed("listener refused"), new SeatReceiptLost(),
    new SeatRequestNotSent("launch refused"), new SeatRouteUnavailable("Seat route stopped sending data"),
    new SeatRouteUnavailable("Seat response exceeded the output limit"), new SeatRouteUnavailable("Seat credential changed during the run"),
    new SeatRouteUnavailable("Seat route could not be reached"), new DOMException("stopped", "AbortError"),
    new DOMException("timed out", "TimeoutError"), ...[302, 400, 401, 403, 404].map(status => new Response("", { status })),
  ]) {
    const clock = { now: Date.now() };
    let attempts = 0;
    await retryReview(clock, () => {
      attempts += 1;
      if (refusal instanceof Response) return Promise.resolve(refusal);
      throw refusal;
    });
    assert.equal(attempts, 1, refusal instanceof Response ? String(refusal.status) : refusal.message);
  }
});

function connectionBreak() {
  return Object.assign(new Error("fixture connection broke"), { [gatewayConnectionBroke]: true });
}

async function retryReview(clock: { now: number }, fetchProvider: (url: string, request: RequestInit) => Promise<Response>, budget = 400_000) {
  let usage: { rateLimitRetries?: number; rateLimitWaitMs?: number } = {};
  const result = await main({
    ...defaultCriticDependencies({ providerUrls: {}, fetchProvider, buildTools: () => [],
      buildToolRuntime: () => ({ close() {}, isEvalContamination: () => false, run: () => assert.fail("Unexpected tool request") }) }),
    argv: ["node", "agentic-critic", "--base-ref=HEAD", "--base-url=http://localhost/v1", "--model=review-fixture"],
    cwd: tmpdir(), readDiff: () => ({ changed: "", diff: "" }), stdin: Readable.from(["Review focus"]),
    env: { CRITIC_USAGE_FILE: "usage" },
    providerRetryDeadlineAt: clock.now + budget,
    rateLimitSleeper: { random: () => 0, sleep: milliseconds => { clock.now += milliseconds; return Promise.resolve(); } },
    stdout() {}, stderr() {}, setExitCode() {},
    writeUsageFile: (_path, content) => { usage = JSON.parse(content) as typeof usage; },
  });
  return { result, usage };
}
