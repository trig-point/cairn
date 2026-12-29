import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { publishBundleChecks } from "./queue-result.mts";

// The first-parent history of the no-draft trial bundle, from its tested push.
const base = "9d97400da076dca84dd87971698acad9c0077016";
const first = "7d51085b9fb98ba4cf7c7cead0ae8a38c23d3e3b";
const second = "c228c6d61b2b1e5296a1c8c5f7f093e489c00b19";
const head = "140eec10d913ebff69102ef23ced87c10c1168be";
const oldHead = "ab25cb18aa9d09856b65df40c2bd8706f024d97d";
const newerHead = "f".repeat(40);
const testedHeads = [oldHead, "89d1b376ded0ee2c1b26ce92032af81b16f2eab4", "6bc592a9725914744ad23ffce9e213d1c1a31eeb"];
const history = [
  head, `${second} ${testedHeads[2]}`, "Merge of PR 21",
  second, `${first} ${testedHeads[1]}`, "Merge of PR 20",
  first, `${base} ${oldHead}`, "Merge of PR 19", "",
].join("\0");
const repositoryUrl = GITHUB_WEB_ORIGIN + "/owner/repo";
const endpoint = { repositoryApi: "/repos/owner/repo", token: "fixture", runUrl: repositoryUrl + "/actions/runs/42", runAttempt: "1" };
type ActionCheck = { id: number; name: string; head_sha: string; status: string; conclusion?: string; details_url?: string; output?: { title?: string; summary?: string | null } | null; app?: { id: number } };
type RequestOverride = (path: string, options: RequestInit, checks: ActionCheck[]) => Response | undefined;

function rememberCheck(checks: ActionCheck[], request: ActionCheck): ActionCheck {
  const id = checks.length + 2;
  const check = { ...request, id, app: request.app ?? { id: 15368 }, details_url: repositoryUrl + "/runs/" + id };
  checks.push(check);
  return check;
}

function checksApi(override?: RequestOverride) {
  const checks: ActionCheck[] = [];
  const requests: string[] = [];
  const guardrails = (conclusion?: string, status = "completed", tested = head) => Response.json({
    total_count: 1, check_runs: [{ name: "guardrails", head_sha: tested, status, conclusion, app: { id: 15368 }, id: 1 }],
  });
  const request = (path: string, options: RequestInit): Promise<Response> => {
    requests.push(`${options.method} ${path}`);
    const controlled = override?.(path, options, checks);
    if (controlled) return Promise.resolve(controlled);
    if (path.startsWith(`${endpoint.repositoryApi}/commits/${head}/check-runs?`)) return Promise.resolve(guardrails("success"));
    if (path.endsWith("/pulls/19")) return Promise.resolve(Response.json({ head: { sha: newerHead } }));
    if (options.method === "GET") {
      const checkRuns = checks.filter(check => path.startsWith(`${endpoint.repositoryApi}/commits/${check.head_sha}/check-runs?`));
      return Promise.resolve(Response.json({ total_count: checkRuns.length, check_runs: checkRuns }));
    }
    assert.ok(typeof options.body === "string");
    const check = JSON.parse(options.body) as ActionCheck;
    if (options.method === "POST") {
      assert.equal(path, `${endpoint.repositoryApi}/check-runs`);
      assert.equal(check.name, "ci-result");
      assert.equal(check.status, "in_progress");
      assert.ok(!("details_url" in check));
      return Promise.resolve(Response.json(rememberCheck(checks, check), { status: 201 }));
    }
    assert.equal(options.method, "PATCH");
    const id = Number(path.split("/").at(-1));
    const existing = checks.find(item => item.id === id);
    assert.ok(existing);
    Object.assign(existing, check);
    return Promise.resolve(Response.json(existing));
  };
  return { checks, requests, request };
}

void test("a bundle posts checks to its tested second parents even when a PR has a newer head", async () => {
  const api = checksApi();
  const receipt = await publishBundleChecks(history, head, base, endpoint, api.request);
  assert.deepEqual(receipt.map(member => member.number), [19, 20, 21]);
  assert.deepEqual(api.checks.map(check => check.head_sha), testedHeads);
  assert.deepEqual(api.checks.map(check => check.details_url), [2, 3, 4].map(id => repositoryUrl + "/runs/" + id));
  for (const [index, check] of api.checks.entries()) {
    assert.equal(check.output?.summary, `Tested PR #${19 + index} at ${testedHeads[index]} in bundle ${head}.\n\n[Workflow run](${endpoint.runUrl}), attempt 1`);
  }
  assert.ok(api.checks.every(check => check.conclusion === "success" && check.head_sha !== newerHead));
  assert.ok(!api.requests.some(path => path.includes("/pulls/")));
});

void test("a broken or incomplete bundle history posts no checks", async () => {
  const request = () => assert.fail("posted a check before validating every member");
  for (const invalid of [
    "", history.replace("Merge of PR 19", "Unrelated commit"), history.replace("Merge of PR 19", "Merge of PR 20"),
    history.replace(`${base} ${oldHead}`, base), history.replace(`${base} ${oldHead}`, `${newerHead} ${oldHead}`),
    history.replace(`${base} ${oldHead}`, `${base} ${testedHeads[1]}`),
    history.split("\0").slice(0, 6).join("\0") + "\0",
  ]) await assert.rejects(publishBundleChecks(invalid, head, base, endpoint, request), /bundle/i);
});

void test("a publish reply must confirm the GitHub Actions check on the exact tested head", async () => {
  for (const override of [{ head_sha: newerHead }, { app: { id: 42 } }, { output: { summary: "Unexpected run" } }, { conclusion: "neutral" }]) {
    const api = checksApi((_path, options, checks) => {
      if (options.method !== "POST") return undefined;
      assert.ok(typeof options.body === "string");
      const check = JSON.parse(options.body) as ActionCheck;
      if (check.head_sha !== oldHead) return undefined;
      const created = rememberCheck(checks, check);
      return Response.json({ ...created, ...override }, { status: 201 });
    });
    await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /did not confirm/u);
    assert.deepEqual(api.checks.map(check => check.conclusion), ["failure", "failure"]);
  }
  const api = checksApi((_path, options) => options.method === "POST" ? new Response(null, { status: 403 }) : undefined);
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /HTTP 403/u);
});

void test("bundle checks wait for passing Guardrails on the exact bundle before writing", async () => {
  let clock = 0;
  const poll = { now: () => clock, wait: (milliseconds: number) => { clock += milliseconds; return Promise.resolve(); } };
  const api = checksApi((_path, options, checks) => {
    if (options.method !== "GET" || clock > 0) return undefined;
    assert.deepEqual(checks, []);
    return Response.json({ total_count: 0, check_runs: [] });
  });
  await publishBundleChecks(history, head, base, endpoint, api.request, poll);
  assert.deepEqual(api.requests.slice(0, 3).map(call => call.split(" ")[0]), ["GET", "GET", "POST"]);
  for (const testedHead of [head, newerHead]) {
    clock = 0;
    const failed = checksApi(() => Response.json({
      total_count: 1, check_runs: [{
        id: 1, name: "guardrails", head_sha: testedHead, app: { id: 15368 },
        status: "completed", conclusion: testedHead === head ? "failure" : "success",
      }],
    }));
    await assert.rejects(publishBundleChecks(history, head, base, endpoint, failed.request, poll), /Guardrails/u);
    assert.ok(failed.requests.every(call => call.startsWith("GET ")));
  }
});

void test("bundle publication retries failed writes and marks all created checks failed if a write still fails", async () => {
  let postAttempts = 0;
  let updateAttempts = 0;
  const api = checksApi((path, options) => {
    if (options.method === "POST" && ++postAttempts === 1) return new Response(null, { status: 503 });
    if (options.method !== "PATCH" || !path.endsWith("/3")) return undefined;
    assert.ok(typeof options.body === "string");
    const patch = JSON.parse(options.body) as { conclusion: string };
    if (patch.conclusion !== "success") return undefined;
    updateAttempts += 1;
    return new Response(null, { status: 503 });
  });
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /failed twice.*503/u);
  assert.equal(postAttempts, 4);
  assert.equal(updateAttempts, 2);
  assert.deepEqual(api.checks.map(check => check.conclusion), ["failure", "failure", "failure"]);

  let attempts = 0;
  const failedCreate = checksApi((_path, options) => options.method === "POST" && ++attempts >= 3 ? new Response(null, { status: 503 }) : undefined);
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, failedCreate.request), /failed twice.*503/u);
  assert.equal(attempts, 4);
  assert.deepEqual(failedCreate.checks.map(check => check.conclusion), ["failure", "failure"]);
});

void test("a transient Guardrails read failure is retried before any bundle checks are written", async () => {
  let reads = 0;
  const api = checksApi((_path, options, checks) => {
    if (options.method !== "GET") return undefined;
    assert.deepEqual(checks, []);
    if (++reads === 1) return new Response(null, { status: 502 });
    return undefined;
  });
  await publishBundleChecks(history, head, base, endpoint, api.request);
  assert.equal(reads, 2);
  assert.deepEqual(api.checks.map(check => check.conclusion), ["success", "success", "success"]);
});

void test("unconfirmed creates close only this run's checks before retrying or giving up", async () => {
  for (const giveUp of [false, true]) {
    let attempts = 0;
    const api = checksApi((path, options, checks) => {
      if (options.method === "GET" && path.includes(oldHead)) {
        return Response.json({ total_count: checks.length, check_runs: checks });
      }
      if (options.method !== "POST") return undefined;
      assert.ok(typeof options.body === "string");
      const check = JSON.parse(options.body) as ActionCheck;
      if (check.head_sha !== oldHead) return undefined;
      attempts += 1;
      if (attempts === 1) {
        const { output, ...withoutOutput } = check;
        const summary = output?.summary;
        assert.ok(summary);
        const unrelated = [
          { ...check, output: { summary: summary.replace(endpoint.runUrl, repositoryUrl + "/actions/runs/99") } },
          { ...check, output: { summary: summary.replace(head, newerHead) } },
          { ...check, output: { summary: summary.replace("#19", "#29") } },
          { ...check, output: { summary: summary.replace(oldHead, newerHead) } },
          { ...check, head_sha: newerHead },
          { ...check, app: { id: 42 } },
          { ...check, name: "another-check" },
          withoutOutput,
        ];
        for (const other of unrelated) rememberCheck(checks, { ...other, status: "completed", conclusion: "success" });
      } else {
        assert.equal(checks.at(-1)?.conclusion, "failure", "the first unconfirmed check should be closed before the retry");
        if (!giveUp) return undefined;
      }
      rememberCheck(checks, check);
      return new Response(null, { status: 502 });
    });
    const result = publishBundleChecks(history, head, base, endpoint, api.request);
    if (giveUp) await assert.rejects(result, /failed twice.*502/u);
    else await result;
    assert.equal(attempts, 2);
    assert.deepEqual(api.checks.slice(0, 8).map(check => check.conclusion), Array.from({ length: 8 }, () => "success"));
    assert.deepEqual(api.checks.slice(8).map(check => check.conclusion), giveUp ? ["failure", "failure"] : ["failure", "success", "success", "success"]);
  }
});

void test("a failed recovery lookup reports the unconfirmed PR head and stops creating checks", async () => {
  let posts = 0;
  let recoveryReads = 0;
  const api = checksApi((path, options) => {
    if (options.method === "GET" && path.includes(testedHeads[1]!)) {
      recoveryReads += 1;
      return new Response(null, { status: 502 });
    }
    if (options.method === "POST" && ++posts > 1) return new Response(null, { status: 503 });
    return undefined;
  });
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request),
    error => error instanceof Error && error.message.includes(`PR #20 at ${testedHeads[1]}`));
  assert.equal(posts, 2);
  assert.equal(recoveryReads, 2);
  assert.equal(api.checks[0]?.conclusion, "failure");
});

void test("failed rollback identifies every PR head whose check may still be green", async () => {
  const api = checksApi((path, options) => {
    if (options.method !== "PATCH") return undefined;
    assert.ok(typeof options.body === "string");
    const patch = JSON.parse(options.body) as { conclusion: string };
    const lastCheck = path.endsWith("/4");
    if (patch.conclusion === "success" ? lastCheck : !lastCheck) return new Response(null, { status: 503 });
    return undefined;
  });
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(`PR #19 at ${testedHeads[0]}`));
    assert.ok(error.message.includes(`PR #20 at ${testedHeads[1]}`));
    assert.ok(!error.message.includes(`PR #21 at ${testedHeads[2]}`));
    return true;
  });
  assert.deepEqual(api.checks.map(check => check.conclusion), ["success", "success", "failure"]);
});

void test("pending check creation, recovery lookup and updates report their progress after two seconds", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const api = checksApi();
  const steps = [
    { method: "POST", title: "Creating", waiting: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() },
    { method: "GET", title: "Looking up", waiting: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() },
    { method: "PATCH", title: "Updating", waiting: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() },
  ];
  const progress: string[] = [];
  let clock = 0;
  let next = 0;
  const publication = publishBundleChecks(history, head, base, endpoint, (path, options) => {
    const request = steps[next];
    if (!request || request.method !== options.method) return api.request(path, options);
    next += 1;
    request.waiting.resolve();
    return request.resume.promise.then(() => request.method === "POST" ? new Response(null, { status: 502 }) : api.request(path, options));
  }, { now: () => clock, progress: (message: string) => progress.push(message) });
  try {
    for (const [index, step] of steps.entries()) {
      await Promise.race([step.waiting.promise, publication]);
      clock += 1_999;
      context.mock.timers.tick(1_999);
      assert.equal(progress.length, index);
      clock += 1;
      context.mock.timers.tick(1);
      assert.equal(progress[index], `${step.title} ci-result for PR #19 (2s elapsed)`);
      step.resume.resolve();
    }
  } finally {
    for (const step of steps) step.resume.resolve();
    context.mock.timers.reset();
    await publication;
  }
  assert.equal(progress.length, steps.length);
});

void test("a rerun recovers only its own attempt on the same PR head", async () => {
  let rerun = false;
  let returned502 = false;
  const api = checksApi((_path, options, checks) => {
    if (!rerun || returned502 || options.method !== "POST") return undefined;
    assert.ok(typeof options.body === "string");
    const pending = JSON.parse(options.body) as ActionCheck;
    assert.equal(pending.head_sha, oldHead);
    rememberCheck(checks, pending);
    returned502 = true;
    return new Response(null, { status: 502 });
  });
  await publishBundleChecks(history, head, base, endpoint, api.request);
  rerun = true;
  await publishBundleChecks(history, head, base, { ...endpoint, runAttempt: "2" }, api.request);
  assert.equal(returned502, true);
  assert.deepEqual(api.checks.map(check => check.conclusion), ["success", "success", "success", "failure", "success", "success", "success"]);
});

void test("publication requires a valid Actions run attempt before any API calls", async () => {
  const request = () => assert.fail("invalid attempt contacted GitHub");
  for (const runAttempt of [undefined, "", "0", "-1", "1.5", " 2", "2\\n", "9".repeat(20)]) {
    await assert.rejects(publishBundleChecks(history, head, base, { ...endpoint, runAttempt }, request), /invalid GitHub Actions run attempt/u);
  }
});
