import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { DELIVERY_APP_PERMISSIONS, readDeliveredDecision } from "../src/design-decision-delivery.ts";
import type { RepositoryToken } from "../src/github-app.ts";

const REPO = "trig-point/cairn";
const BASE = "1".repeat(40), PARENT = "2".repeat(40), HEAD = "3".repeat(40), MERGE = "4".repeat(40), OTHER = "5".repeat(40);
const PR1683 = {
  base: "466cd85c28919afed4396948c61cbb747949a060",
  head: "9119ac62c96f8944dda29a818b32252e4aef6e28",
  parent: "8e578d3cf1fb43596ff54208167888a3fb6b5abe",
  merge: "02759d9cdda78125bd5a8c4bf159f7aa93918f80",
} as const;

type MockOptions = Readonly<{
  token?: RepositoryToken; parents?: readonly string[]; commitFiles?: number;
  commitHeaders?: Record<string, string>; compareHeaders?: Record<string, string>;
  reviewed: string; delivered: string; between?: string;
  mergeSha?: string; baseSha?: string; headSha?: string;
}>;

function createReader(options: MockOptions) {
  const requests: string[] = [], diagnostics: unknown[] = [];
  const mergeSha = options.mergeSha ?? MERGE, baseSha = options.baseSha ?? BASE, headSha = options.headSha ?? HEAD;
  const parents = options.parents ?? [baseSha], commitFiles = options.commitFiles ?? 1;
  const token = options.token ?? { kind: "token" as const, token: "app-token", expiresAt: "2027-01-01T00:00:00Z" };
  const fetchMock: typeof fetch = (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    requests.push(`${url.pathname}${url.search}`);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer app-token");
    if (url.pathname === `/repos/${REPO}/commits/${mergeSha}`) {
      return Promise.resolve(new Response(JSON.stringify({
        sha: mergeSha, parents: parents.map(sha => ({ sha })),
        files: Array.from({ length: commitFiles }, (_, index) => ({ filename: `file-${index}.ts` })),
      }), { status: 200, headers: options.commitHeaders }));
    }
    if (url.pathname === `/repos/${REPO}/compare/${baseSha}...${headSha}`) return Promise.resolve(new Response(options.reviewed, { status: 200, headers: options.compareHeaders }));
    if (url.pathname === `/repos/${REPO}/compare/${parents[0]}...${mergeSha}`) return Promise.resolve(new Response(options.delivered, { status: 200, headers: options.compareHeaders }));
    if (options.between !== undefined && url.pathname === `/repos/${REPO}/compare/${baseSha}...${parents[0]}`) return Promise.resolve(new Response(options.between, { status: 200, headers: options.compareHeaders }));
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return { read: readDeliveredDecision(() => Promise.resolve(token), fetchMock, error => diagnostics.push(error)), requests, diagnostics };
}

const repeatedContextDiff = (startLine: number, replacement = "const mode = 'reviewed';") => [
  "diff --git a/src/policy.ts b/src/policy.ts",
  "index 1111111..2222222 100644",
  "--- a/src/policy.ts",
  "+++ b/src/policy.ts",
  `@@ -${startLine},7 +${startLine},7 @@`,
  " // block start",
  " function check() {",
  "   const ready = true;",
  "-  const mode = 'old';",
  `+  ${replacement}`,
  "   return ready;",
  " }",
  " // block end",
  "",
].join("\n");

void test("rejects a moved edit from line 4 to line 24 with identical surrounding context", async () => {
  assert.deepEqual(DELIVERY_APP_PERMISSIONS, { contents: "read" });
  const { read, requests } = createReader({ reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(21) });
  assert.equal(await read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, new AbortController().signal), false);
  assert.equal(requests.length, 3);
});

void test("rejects an edited merge with identical file paths and unchanged line counts", async () => {
  const signal = new AbortController().signal;
  const edited = createReader({ reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1, "const mode = 'tampered';") });
  assert.equal(await edited.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  assert.equal(edited.requests.length, 3);

  const wrongSecondParent = createReader({ parents: [BASE, OTHER], reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) });
  assert.equal(await wrongSecondParent.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  assert.equal(wrongSecondParent.requests.length, 1);

  const validTwoParent = createReader({ parents: [BASE, HEAD], reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) });
  assert.equal(await validTwoParent.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  assert.equal(validTwoParent.requests.length, 3);
});

void test("rejects file mode mismatches while accepting matching modes and renames", async () => {
  const signal = new AbortController().signal, reviewed = repeatedContextDiff(1);
  assert.equal(await createReader({ reviewed, delivered: reviewed.replace("100644", "100755") }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  const explicitModeMismatch = reviewed.replace("index 1111111..2222222 100644", "old mode 100644\nnew mode 100755\nindex 1111111..2222222");
  assert.equal(await createReader({ reviewed, delivered: explicitModeMismatch }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);

  const modeChangeAndRename = [
    "diff --git a/bin/tool.sh b/bin/tool.sh", "old mode 100644", "new mode 100755",
    "diff --git a/src/old-name.ts b/src/new-name.ts", "similarity index 100%", "rename from src/old-name.ts", "rename to src/new-name.ts", "",
  ].join("\n");
  assert.equal(await createReader({ commitFiles: 2, reviewed: modeChangeAndRename, delivered: modeChangeAndRename }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 2, signal), true);
});

void test("accepts a valid hunk shift from an earlier base-to-parent insertion and rejects wrong shifts", async () => {
  const signal = new AbortController().signal;
  const between = [
    "diff --git a/src/policy.ts b/src/policy.ts", "index 1111111..aaaaaaa 100644", "--- a/src/policy.ts", "+++ b/src/policy.ts",
    "@@ -2,6 +2,9 @@", " line 2", " line 3", " line 4", "+added 1", "+added 2", "+added 3", " line 5", " line 6", " line 7", "",
  ].join("\n");
  const validShift = createReader({ parents: [PARENT], reviewed: repeatedContextDiff(20), between, delivered: repeatedContextDiff(23) });
  assert.equal(await validShift.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  assert.equal(validShift.requests.length, 4);

  const wrongShift = createReader({ parents: [PARENT], reviewed: repeatedContextDiff(20), between, delivered: repeatedContextDiff(24) });
  assert.equal(await wrongShift.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
});

void test("accepts PR #1683 compose.ts shift from line 3085 to 3091 under base advancement", async () => {
  const signal = new AbortController().signal;
  const composeReviewed = [
    "diff --git a/packages/sidecar/src/compose.ts b/packages/sidecar/src/compose.ts",
    "index 7a81d89bf8..95e0db5468 100644", "--- a/packages/sidecar/src/compose.ts", "+++ b/packages/sidecar/src/compose.ts",
    "@@ -48,7 +48,7 @@ import { configuredPageOrigin } from '@cairn/contract/config';",
    " import { SERVER_LOCK_COMMAND } from '@cairn/host-service';", " import { readMoveRefusal } from '@cairn/contract/host-record';", " import { isLiveOperator } from './access/index.ts';",
    "-import { createHash, randomUUID } from 'node:crypto';", "+import { randomUUID } from 'node:crypto';",
    " import { rm } from 'node:fs/promises';", " import { dirname, join } from 'node:path';", " import { createMovePipe } from './move-pipe.ts';",
    "@@ -3085,7 +3087,7 @@ async function composeStartedSidecar(",
    "         gatewayRecordWatch()?.close();", "         // A lookup may outlast shutdown, so its waiters are released before the server closes.", "         trackedWork.stopLookups();",
    "-        const decisionReadingsStopped = decisionCompliance.stop();", "+        const decisionReadingsStopped = Promise.all([decisionCompliance.stop(), drainWithin(pullCompliance.stop(), options.drainTimer)]);",
    "         openPullsLoop?.stop();", "         lookupsStopping.abort();", "         laneAutoClose?.close();", "",
  ].join("\n");
  const baseToParent = [
    "diff --git a/docs/unrelated.png b/docs/unrelated.png", "new file mode 100644", "index 0000000..1111111", "Binary files /dev/null and b/docs/unrelated.png differ",
    "diff --git a/packages/sidecar/src/compose.ts b/packages/sidecar/src/compose.ts",
    "index 7a81d89bf8..481c69304e 100644", "--- a/packages/sidecar/src/compose.ts", "+++ b/packages/sidecar/src/compose.ts",
    "@@ -239,7 +239,7 @@ import {",
    " import { PaneRecentReader } from './pane-recent/index.ts';", " import { SessionListReader } from './session-list/index.ts';", " import { agentCommandDisposition } from './agent-command.ts';",
    "-import { agentMessageDisposition } from './agent-message.ts';", "+import { agentMessageDisposition, orchestratorWakeRecipients } from './agent-message.ts';",
    " import { agentCompactDisposition } from './compact-press.ts';", " import { agentRestartsDisposition } from './agent-restarts.ts';", " import { laneCopiesDisposition } from './lane-copies-read.ts';",
    "@@ -3028,6 +3028,12 @@ async function composeStartedSidecar(",
    "   }));", "   const inboxWake = startAfterOpen(() => directorInboxWake({", "     inbox, asks, feed: consumer,",
    "+    ...(configuredUplink === undefined ? {} : { orchestrators: {", "+      inbox: inbox.hostInbox,",
    "+      recipients: () => orchestratorWakeRecipients(messageRouting, senderIdentity),", "+      onChange: listener => inbox.onHostInboxChange(listener),",
    "+      requireIdleComposerFor: nodeId => uplink?.requireIdleComposerFor(nodeId) === true,", "+    } }),",
    "     director: () => directorNoticeTarget(consumer, readDesignatedDirector()),", "     authority: machineAuthority, leases, input: inputHandler,",
    "     isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true,", "",
  ].join("\n");
  const composeDelivered = composeReviewed
    .replace("index 7a81d89bf8..95e0db5468 100644", "index 481c69304e..513e8cb114 100644")
    .replace("@@ -3085,7 +3087,7 @@", "@@ -3091,7 +3093,7 @@");

  const valid = createReader({ baseSha: PR1683.base, headSha: PR1683.head, parents: [PR1683.parent], mergeSha: PR1683.merge, reviewed: composeReviewed, between: baseToParent, delivered: composeDelivered });
  assert.equal(await valid.read(REPO, { head: PR1683.head, merge: PR1683.merge }, PR1683.base, 1, signal), true);
  assert.equal(valid.requests.length, 4);

  const wrong = createReader({
    baseSha: PR1683.base, headSha: PR1683.head, parents: [PR1683.parent], mergeSha: PR1683.merge,
    reviewed: composeReviewed, between: baseToParent, delivered: composeDelivered.replace("@@ -3091,7 +3093,7 @@", "@@ -3092,7 +3094,7 @@"),
  });
  assert.equal(await wrong.read(REPO, { head: PR1683.head, merge: PR1683.merge }, PR1683.base, 1, signal), false);
});

void test("returns undefined for overlapping base edits, binary diffs, oversized diffs, pagination headers, and missing tokens", async () => {
  const signal = new AbortController().signal;
  assert.equal(await createReader({ parents: [PARENT], reviewed: repeatedContextDiff(10), between: repeatedContextDiff(11, "const mode = 'base';"), delivered: repeatedContextDiff(10) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const binary = "diff --git a/assets/logo.png b/assets/logo.png\nindex 1111111..2222222 100644\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";
  assert.equal(await createReader({ reviewed: binary, delivered: binary }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const oversized = `${repeatedContextDiff(1)}+${"x".repeat(512 * 1024)}\n`;
  assert.equal(await createReader({ reviewed: oversized, delivered: oversized }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const link = { link: `<${GITHUB_API_ORIGIN}/next>; rel="next"` };
  assert.equal(await createReader({ commitHeaders: link, reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(await createReader({ compareHeaders: link, reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const missingToken = createReader({ token: { kind: "no-app" }, reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) });
  assert.equal(await missingToken.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(missingToken.requests.length, 0);

  const truncated = repeatedContextDiff(1).replace(" // block end\n", "");
  assert.equal(await createReader({ reviewed: truncated, delivered: truncated }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(await createReader({ parents: [BASE, HEAD, OTHER], reviewed: repeatedContextDiff(1), delivered: repeatedContextDiff(1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
});
