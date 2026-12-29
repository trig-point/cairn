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
const endpoint = { url: "https://example.invalid/repos/owner/repo/check-runs", token: "fixture", runUrl: "https://example.invalid/run/42" };

void test("a bundle posts checks to its tested second parents even when a PR has a newer head", async () => {
  const posted: string[] = [];
  const request = (url: string, options: RequestInit) => {
    if (url.endsWith("/pulls/19")) return Promise.resolve(Response.json({ head: { sha: newerHead } }));
    assert.equal(url, endpoint.url);
    assert.equal(options?.method, "POST");
    const body = options.body;
    assert.ok(typeof body === "string");
    const check = JSON.parse(body) as { head_sha: string; name: string; conclusion: string; details_url: string };
    assert.equal(check.name, "ci-result");
    assert.equal(check.conclusion, "success");
    assert.equal(check.details_url, endpoint.runUrl);
    posted.push(check.head_sha);
    return Promise.resolve(Response.json({ ...check, app: { id: 15368 } }, { status: 201 }));
  };
  const receipt = await publishBundleChecks(history, head, base, endpoint, request);
  assert.deepEqual(receipt.map(member => member.number), [19, 20, 21]);
  assert.deepEqual(posted, testedHeads);
  assert.ok(!posted.includes(newerHead));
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
    const request = (_url: string, options: RequestInit) => {
      assert.ok(typeof options.body === "string");
      const check = JSON.parse(options.body) as { head_sha: string };
      const reply = { ...check, app: { id: 15368 }, ...(check.head_sha === oldHead ? override : {}) };
      return Promise.resolve(Response.json(reply, { status: 201 }));
    };
    await assert.rejects(publishBundleChecks(history, head, base, endpoint, request), /did not confirm/u);
  }
  await assert.rejects(publishBundleChecks(history, head, base, endpoint, () => Promise.resolve(new Response(null, { status: 403 }))), /HTTP 403/u);
});
