import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config-values";

import {
  applyBuildRevisionResult,
  checkServedBuildRevision,
  createBuildRevisionRunner,
  createConnectionBoundBuildCheck,
  createReconnectBuildCheck,
  dismissBuildRevisionNotice,
  type BuildRevisionCheckResult,
  type BuildRevisionFetcher,
} from "../src/app/buildRevision.ts";

const currentRevision = "1111111111111111111111111111111111111111";
const deployedRevision = "2222222222222222222222222222222222222222";
const replacementRevision = "3333333333333333333333333333333333333333";
const sourcePath = SOURCE_REVISION_URL_PATH;

function responseFetcher(responseBody: string, ok = true): BuildRevisionFetcher {
  return () => Promise.resolve({
    ok,
    text: () => Promise.resolve(responseBody),
  });
}

void test("a matching served revision does not offer a reload", async () => {
  const result = await checkServedBuildRevision(
    currentRevision,
    sourcePath,
    responseFetcher(currentRevision),
  );

  assert.deepEqual(result, { kind: "match", revision: currentRevision });
});

void test("a different served revision offers a reload", async () => {
  const requests: Array<{ requestPath: string; cache: RequestCache | undefined }> = [];
  const fetcher: BuildRevisionFetcher = (requestPath, options) => {
    requests.push({ requestPath, cache: options.cache });
    return Promise.resolve({
      ok: true,
      text: () => Promise.resolve(`${deployedRevision}\n`),
    });
  };

  const result = await checkServedBuildRevision(currentRevision, sourcePath, fetcher);

  assert.deepEqual(result, { kind: "update", revision: deployedRevision });
  assert.deepEqual(requests, [{ requestPath: sourcePath, cache: "no-store" }]);
});

void test("a failed revision fetch is unavailable instead of a match", async () => {
  const fetcher: BuildRevisionFetcher = () => Promise.reject(new Error("network unavailable"));

  const result = await checkServedBuildRevision(currentRevision, sourcePath, fetcher);

  assert.deepEqual(result, { kind: "unavailable" });
});

void test("completed reconnects trigger exactly one revision check", () => {
  const connectionStatuses = [
    "idle",
    "connecting",
    "open",
    "authenticated",
    "reconnecting",
    "closed",
    "disabled",
    "missing-auth",
  ] as const;

  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...connectionStatuses)),
      (statusSequence) => {
        let checkCount = 0;
        let expectedCheckCount = 0;
        let reconnectPending = false;
        const observeConnection = createReconnectBuildCheck(() => {
          checkCount += 1;
        });

        for (const status of statusSequence) {
          if (status === "reconnecting") {
            reconnectPending = true;
          } else if (status === "authenticated" && reconnectPending) {
            expectedCheckCount += 1;
            reconnectPending = false;
          }
          observeConnection(status);
        }

        assert.equal(checkCount, expectedCheckCount);
      },
    ),
  );
});

void test("a short browser drop does not trigger a revision check", () => {
  let checks = 0;
  let quick = true;
  const observe = createReconnectBuildCheck(() => { checks += 1; }, () => !quick);
  observe("reconnecting");
  observe("authenticated");
  assert.equal(checks, 0);
  quick = false;
  observe("reconnecting");
  observe("authenticated");
  assert.equal(checks, 1);
});

void test("a revision read from before a browser drop cannot show an update after reconnecting", async () => {
  let generation = 0;
  let quiet = false;
  let answer: ((result: BuildRevisionCheckResult) => void) | undefined;
  const check = createConnectionBoundBuildCheck(
    () => new Promise((resolve) => { answer = resolve; }),
    () => ({ generation, quiet }),
  );
  const pending = check();
  generation += 1;
  answer?.({ kind: "update", revision: deployedRevision });
  assert.deepEqual(await pending, { kind: "unavailable" });
  quiet = true;
  assert.deepEqual(await check(), { kind: "unavailable" });
});

void test("a new revision restores a notice dismissed for the previous revision", () => {
  const firstNotice = applyBuildRevisionResult(null, { kind: "update", revision: deployedRevision });
  const dismissedNotice = dismissBuildRevisionNotice(firstNotice);
  const unavailableNotice = applyBuildRevisionResult(dismissedNotice, { kind: "unavailable" });
  const sameRevisionNotice = applyBuildRevisionResult(unavailableNotice, {
    kind: "update",
    revision: deployedRevision,
  });
  const changedRevisionNotice = applyBuildRevisionResult(sameRevisionNotice, {
    kind: "update",
    revision: replacementRevision,
  });
  const matchingNotice = applyBuildRevisionResult(changedRevisionNotice, {
    kind: "match",
    revision: currentRevision,
  });

  assert.deepEqual(sameRevisionNotice, { revision: deployedRevision, dismissed: true });
  assert.deepEqual(changedRevisionNotice, { revision: replacementRevision, dismissed: false });
  assert.equal(matchingNotice, null);
});

void test("a regular build check in flight at reconnect still reloads, and a failed read keeps reload permission until one succeeds", async () => {
  const reloaded: string[] = [];
  const results: BuildRevisionCheckResult[] = [];
  let hold: ((result: BuildRevisionCheckResult) => void) | undefined;
  const scripted: Array<BuildRevisionCheckResult | "hold"> = [
    "hold",
    { kind: "update", revision: "rev-2" },
    "hold",
    { kind: "update", revision: "rev-3b" },
    "hold",
    { kind: "unavailable" },
    { kind: "update", revision: "rev-4" },
    { kind: "unavailable" },
    { kind: "match", revision: currentRevision },
    { kind: "update", revision: "rev-5" },
  ];
  const runner = createBuildRevisionRunner({
    check: () => {
      const next = scripted.shift();
      return next === "hold"
        ? new Promise<BuildRevisionCheckResult>((resolve) => { hold = resolve; })
        : Promise.resolve(next ?? { kind: "unavailable" });
    },
    onReconnectUpdate: (revision) => { reloaded.push(revision); return true; },
    onResult: (result) => { results.push(result); },
  });

  // Periodic check in flight fails while reconnect lands -> fresh check runs and reloads.
  const first = runner(false);
  void runner(true);
  hold?.({ kind: "unavailable" });
  await first;
  assert.deepEqual(reloaded, ["rev-2"], "queued reconnect runs a fresh check and reloads");

  // Periodic check started before reconnect resolves with match -> must NOT clear reload permission for reconnect's own check.
  const preReconnectMatch = runner(false);
  void runner(true);
  hold?.({ kind: "match", revision: currentRevision });
  await preReconnectMatch;
  assert.deepEqual(reloaded, ["rev-2", "rev-3b"], "a match to a pre-reconnect check does not end reload permission");

  // Periodic check in flight observes update while reconnect lands -> reloads immediately.
  const second = runner(false);
  void runner(true);
  hold?.({ kind: "update", revision: "rev-3" });
  await second;
  assert.deepEqual(reloaded, ["rev-2", "rev-3b", "rev-3"]);

  // Reconnect read fails -> permission stays until the next read succeeds with an update.
  await runner(true);
  await runner(false);
  assert.deepEqual(reloaded, ["rev-2", "rev-3b", "rev-3", "rev-4"], "a failed reconnect read keeps reload permission");

  // Reconnect read fails, then a match succeeds -> permission is consumed, later update shows banner only.
  await runner(true);
  await runner(false);
  await runner(false);
  assert.deepEqual(reloaded, ["rev-2", "rev-3b", "rev-3", "rev-4"]);
  assert.deepEqual(results.at(-1), { kind: "update", revision: "rev-5" });
});
