import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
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
const singleHistory = (number: number) => [first, `${base} ${oldHead}`, `Merge of PR ${number}`, ""].join("\0");
const repositoryUrl = GITHUB_WEB_ORIGIN + "/owner/repo";
const endpoint = { repositoryApi: "/repos/owner/repo", token: "fixture", runUrl: repositoryUrl + "/actions/runs/42", runAttempt: "1" };
type Status = { state: string; context: string; description: string; target_url: string };
const testedStatusPath = (testedHead: string) => `${endpoint.repositoryApi}/statuses/${testedHead}`;
const guardrails = (bundleHead: string) => ({
  total_count: 1, check_runs: [{ name: "guardrails", head_sha: bundleHead, status: "completed", conclusion: "success", app: { id: 15368 }, id: 1 }],
});

function checksApi(override?: (path: string, status: Status | undefined) => Response | undefined, bundleHead = head) {
  const checks: { path: string; status: Status }[] = [];
  const requests: string[] = [];
  const request = (path: string, options: RequestInit): Promise<Response> => {
    requests.push(`${options.method} ${path}`);
    if (options.method === "GET") {
      assert.ok(path.startsWith(`${endpoint.repositoryApi}/commits/${bundleHead}/check-runs?`));
      return Promise.resolve(override?.(path, undefined) ?? Response.json(guardrails(bundleHead)));
    }
    assert.equal(options.method, "POST");
    assert.ok(typeof options.body === "string");
    const status = JSON.parse(options.body) as Status;
    checks.push({ path, status });
    return Promise.resolve(override?.(path, status) ?? Response.json({ ...status, id: checks.length }, { status: 201 }));
  };
  return { checks, requests, request };
}

void test("a bundle posts pending on every tested PR head before posting success", async () => {
  const api = checksApi();
  const receipt = await publishBundleChecks(history, head, base, endpoint, api.request);
  assert.deepEqual(receipt.map(member => member.number), [19, 20, 21]);
  assert.deepEqual(api.checks, ["pending", "success"].flatMap(state => testedHeads.map((testedHead, index) => ({
    path: testedStatusPath(testedHead), status: {
      state, context: "ci-result", description: `PR #${19 + index} in bundle ${head.slice(0, 12)}, attempt 1`,
      target_url: endpoint.runUrl,
    },
  }))));
});

void test("a single PR posts pending then success with bounded status descriptions", async () => {
  const api = checksApi(undefined, first);
  const maximum = Number.MAX_SAFE_INTEGER;
  await publishBundleChecks(singleHistory(maximum), first, base, { ...endpoint, runAttempt: String(maximum) }, api.request);
  assert.deepEqual(api.checks.map(({ path, status }) => [path, status.state]), [
    [testedStatusPath(oldHead), "pending"], [testedStatusPath(oldHead), "success"],
  ]);
  for (const { status } of api.checks) {
    assert.ok(status.description.length <= 140);
    assert.equal(status.description, `PR #${maximum} in bundle ${first.slice(0, 12)}, attempt ${maximum}`);
  }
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

void test("an unconfirmed status receipt rolls back the attempted head", async () => {
  for (const invalid of [null, { id: undefined }, { id: 0 }, { id: "1" }, { context: "wrong" },
    { state: "success" }, { description: "" }, { target_url: "wrong" }]) {
    const api = checksApi((_path, status) => status?.state === "pending"
      ? Response.json(invalid === null ? null : { ...status, id: 1, ...invalid }, { status: 201 }) : undefined);
    await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /did not confirm/u);
    assert.deepEqual(api.checks.map(({ path, status }) => [path, status.state]), [
      [testedStatusPath(oldHead), "pending"], [testedStatusPath(oldHead), "pending"], [testedStatusPath(oldHead), "failure"],
    ]);
  }
  const api = checksApi((_path, status) => status?.state === "pending" ? Response.json({ ...status, id: 1 }) : undefined);
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /HTTP 200/u);
  assert.deepEqual(api.checks.map(({ status }) => status.state), ["pending", "pending", "failure"]);
});

void test("bundle checks wait for passing Guardrails on the exact bundle before writing", async () => {
  let clock = 0;
  const poll = { now: () => clock, wait: (milliseconds: number) => { clock += milliseconds; return Promise.resolve(); } };
  const api = checksApi((_path, status) => {
    if (status || clock > 0) return undefined;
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

void test("a pending HTTP error fails every attempted head and stops publication", async () => {
  const failedPath = testedStatusPath(testedHeads[1]!);
  const api = checksApi((path, status) => path === failedPath && status?.state === "pending"
    ? new Response(null, { status: 503 }) : undefined);
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /HTTP 503/u);
  assert.deepEqual(api.checks.map(({ path, status }) => [path, status.state]), [
    [testedStatusPath(oldHead), "pending"], [failedPath, "pending"], [failedPath, "pending"],
    [testedStatusPath(oldHead), "failure"], [failedPath, "failure"],
  ]);
});

void test("transient pending and success HTTP errors are retried before the bundle succeeds", async () => {
  const retryPath = testedStatusPath(testedHeads[1]!);
  for (const phase of ["pending", "success"]) {
    let attempts = 0;
    const api = checksApi((path, status) => path === retryPath && status?.state === phase && ++attempts === 1
      ? new Response(null, { status: 502 }) : undefined);
    await publishBundleChecks(history, head, base, endpoint, api.request);
    assert.equal(attempts, 2, phase);
    const latest = new Map(api.checks.map(({ path, status }) => [path, status.state]));
    assert.deepEqual([...latest], testedHeads.map(testedHead => [testedStatusPath(testedHead), "success"]), phase);
    assert.ok(api.checks.every(({ status }) => status.state !== "failure"), phase);
  }
});

void test("a transient Guardrails read failure is retried before any bundle checks are written", async () => {
  let reads = 0;
  const api = checksApi((_path, status) => {
    if (status) return undefined;
    if (++reads === 1) return new Response(null, { status: 502 });
    return undefined;
  });
  await publishBundleChecks(history, head, base, endpoint, api.request);
  assert.equal(reads, 2);
  assert.deepEqual(api.requests.slice(0, 3).map(call => call.split(" ")[0]), ["GET", "GET", "POST"]);
});

void test("a lost second success reply rolls back both heads over HTTP", async () => {
  const saved = new Map<string, string>();
  const writes: string[] = [];
  const secondPath = testedStatusPath(testedHeads[1]!);
  const server = createServer((request, response) => {
    if (request.method === "GET") { response.end(JSON.stringify(guardrails(second))); return; }
    void json(request).then(value => {
      const status = value as Status;
      const path = request.url!;
      writes.push(`${status.state} ${path}`);
      saved.set(path, status.state);
      if (path === secondPath && status.state === "success") { request.socket.destroy(); return; }
      response.writeHead(201).end(JSON.stringify({ ...status, id: writes.length }));
    }).catch(error => response.destroy(error instanceof Error ? error : new Error(String(error))));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  try {
    await listening;
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const repositoryApi = `http://127.0.0.1:${address.port}${endpoint.repositoryApi}`;
    const pair = history.split("\0").slice(3).join("\0");
    await assert.rejects(publishBundleChecks(pair, second, base, { ...endpoint, repositoryApi }), /fetch failed/u);
    const paths = [testedStatusPath(oldHead), secondPath];
    assert.deepEqual(writes.slice(0, 4), ["pending", "success"].flatMap(state => paths.map(path => `${state} ${path}`)));
    assert.equal(writes[4], `success ${secondPath}`);
    assert.deepEqual(writes.slice(5).sort(), paths.map(path => `failure ${path}`).sort());
    assert.deepEqual([...saved], paths.map(path => [path, "failure"]));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

void test("failed rollback identifies every PR head whose check may still be green", async () => {
  const api = checksApi((path, status) => {
    const last = path === testedStatusPath(testedHeads[2]!);
    if (status?.state === "success" ? last : status?.state === "failure" && !last) return new Response(null, { status: 503 });
    return undefined;
  });
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(`PR #19 at ${testedHeads[0]}`));
    assert.ok(error.message.includes(`PR #20 at ${testedHeads[1]}`));
    assert.ok(!error.message.includes(`PR #21 at ${testedHeads[2]}`));
    return true;
  });
  assert.deepEqual(api.checks.filter(({ status }) => status.state === "failure").map(({ path }) => path).sort(),
    [testedHeads[0], testedHeads[0], testedHeads[1], testedHeads[1], testedHeads[2]].map(testedHead => testedStatusPath(testedHead!)).sort());
});

void test("pending, success and rollback writes report their progress after two seconds", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const api = checksApi((_path, status) => status?.state === "success" ? new Response(null, { status: 502 }) : undefined, first);
  const steps = [
    ["pending", "Posting pending"], ["success", "Posting success"], ["failure", "Rolling back"],
  ].map(([state, title]) => ({ state, title, waiting: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() }));
  const progress: string[] = [];
  let clock = 0;
  let next = 0;
  const publication = publishBundleChecks(singleHistory(19), first, base, endpoint, (path, options) => {
    const request = steps[next];
    if (!request || typeof options.body !== "string" || (JSON.parse(options.body) as Status).state !== request.state) return api.request(path, options);
    next += 1;
    request.waiting.resolve();
    return request.resume.promise.then(() => api.request(path, options));
  }, { now: () => clock, progress: (message: string) => progress.push(message) });
  const rejected = assert.rejects(publication, /HTTP 502/u);
  try {
    for (const [index, step] of steps.entries()) {
      await Promise.race([step.waiting.promise, rejected.then(() => assert.fail(`publication ended before ${step.state}`))]);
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
    await rejected;
  }
  assert.equal(progress.length, steps.length);
});

void test("publication requires a valid Actions run attempt before any API calls", async () => {
  const request = () => assert.fail("invalid attempt contacted GitHub");
  for (const runAttempt of [undefined, "", "0", "-1", "1.5", " 2", "2\\n", "9".repeat(20)]) {
    await assert.rejects(publishBundleChecks(history, head, base, { ...endpoint, runAttempt }, request), /invalid GitHub Actions run attempt/u);
  }
});
