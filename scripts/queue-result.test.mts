import assert from "node:assert/strict";
import { test } from "node:test";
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
const endpoint = { repositoryApi: "/repos/owner/repo", token: "fixture", runUrl: "/actions/runs/42" };
type ActionCheck = { id: number; name: string; head_sha: string; status: string; conclusion?: string; details_url?: string; app: { id: number } };
type RequestOverride = (path: string, options: RequestInit, checks: ActionCheck[]) => Response | undefined;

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
    assert.ok(typeof options.body === "string");
    const check = JSON.parse(options.body) as ActionCheck;
    if (options.method === "POST") {
      assert.equal(path, `${endpoint.repositoryApi}/check-runs`);
      assert.equal(check.name, "ci-result");
      assert.equal(check.status, "in_progress");
      assert.equal(check.details_url, endpoint.runUrl);
      const created = { ...check, id: checks.length + 2, app: { id: 15368 } };
      checks.push(created);
      return Promise.resolve(Response.json(created, { status: 201 }));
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
  for (const override of [{ head_sha: newerHead }, { app: { id: 42 } }, { conclusion: "neutral" }]) {
    const api = checksApi((_path, options) => {
      if (options.method !== "POST") return undefined;
      assert.ok(typeof options.body === "string");
      const check = JSON.parse(options.body) as ActionCheck;
      if (check.head_sha !== oldHead) return undefined;
      return Response.json({ ...check, id: 2, app: { id: 15368 }, ...override }, { status: 201 });
    });
    await assert.rejects(publishBundleChecks(history, head, base, endpoint, api.request), /did not confirm/u);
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
