import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config-values";

import {
  applyBuildRevisionResult,
  checkServedBuildRevision,
  createReconnectBuildCheck,
  dismissBuildRevisionNotice,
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
