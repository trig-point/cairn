import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { reportOpenedPullRequest, type ReportDependencies } from "../src/github-pull-request-report.ts";

const OPENED = { repository: "First/Repo", number: 7 };
const RETRY = "Retry: cairn lane pull-request 7 --opened --repository First/Repo\n";

void test("gh says the exact retry when the host did not take the report, and nothing when it did", async () => {
  const run = async (ask: ReportDependencies["ask"], environment: NodeJS.ProcessEnv = { HERDR_PANE_ID: "p1" }) => {
    let stderr = "";
    const output = new PassThrough().on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    await reportOpenedPullRequest(OPENED, environment, output, { ask, signal: () => new AbortController().signal });
    return stderr;
  };
  const sent: unknown[] = [];
  assert.equal(await run(asked => { sent.push([asked.operation, asked.paneId]); return Promise.resolve({ kind: "named", repository: "First/Repo", name: "a", node: "m1" }); }), "");
  assert.deepEqual(sent, [[{ action: "opened" }, "p1"]]);
  const failed = "Cairn did not record who works on this pull request: ";
  assert.equal(await run(() => Promise.reject(new Error("host away"))), `${failed}host away\n${RETRY}`);
  assert.equal(await run(() => Promise.resolve({ kind: "error", code: "refused", detail: "x is already named" })), `${failed}x is already named\n${RETRY}`);
  assert.equal(await run(() => Promise.resolve({ kind: "error", code: "already-named", detail: "y is already named" })), `${failed}y is already named\n`);
  assert.equal(await run(() => assert.fail("asked without a pane"), {}), `${failed}this session has no pane Cairn can trust\nRetry: cairn lane pull-request 7 <agent> --repository First/Repo\n`);
});
