import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { DELIVERY_APP_PERMISSIONS, readDeliveredDecision, readDeliveredDecisionVerdict } from "../src/design-decision-delivery.ts";
import type { RepositoryToken } from "../src/github-app.ts";

const REPO = "trig-point/cairn";
const BASE = "1".repeat(40), PARENT = "2".repeat(40), HEAD = "3".repeat(40), MERGE = "4".repeat(40), OTHER = "5".repeat(40);
const PR1683 = {
  base: "466cd85c28919afed4396948c61cbb747949a060", head: "9119ac62c96f8944dda29a818b32252e4aef6e28",
  parent: "8e578d3cf1fb43596ff54208167888a3fb6b5abe", merge: "02759d9cdda78125bd5a8c4bf159f7aa93918f80",
} as const;

type MockOptions = Readonly<{
  token?: RepositoryToken; parents?: readonly string[]; commitFiles?: number;
  commitHeaders?: Record<string, string>; compareHeaders?: Record<string, string>;
  reviewed: string; delivered: string; between?: string;
  mergeSha?: string; baseSha?: string; headSha?: string;
  reviewedMergeBase?: string; betweenMergeBase?: string; totalCommits?: number;
  failFetch?: Error;
}>;

function createReader(options: MockOptions) {
  const requests: string[] = [], diagnostics: string[] = [];
  const mergeSha = options.mergeSha ?? MERGE, baseSha = options.baseSha ?? BASE, headSha = options.headSha ?? HEAD;
  const parents = options.parents ?? [baseSha], commitFiles = options.commitFiles ?? 1;
  const token = options.token ?? { kind: "token" as const, token: "app-token", expiresAt: "2027-01-01T00:00:00Z" };
  const compareJson = (mergeBaseSha: string, totalCommits: number) => JSON.stringify({
    base_commit: { sha: baseSha }, merge_base_commit: { sha: mergeBaseSha }, total_commits: totalCommits,
  });
  const fetchMock: typeof fetch = (input, init) => {
    if (options.failFetch !== undefined) return Promise.reject(options.failFetch);
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const accept = new Headers(init?.headers).get("accept");
    requests.push(`${url.pathname}${url.search}:${accept}`);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer app-token");
    if (url.pathname === `/repos/${REPO}/commits/${mergeSha}`) {
      return Promise.resolve(new Response(JSON.stringify({
        sha: mergeSha, parents: parents.map(sha => ({ sha })),
        files: Array.from({ length: commitFiles }, (_, index) => ({ filename: `file-${index}.ts` })),
      }), { status: 200, headers: options.commitHeaders }));
    }
    if (url.pathname === `/repos/${REPO}/compare/${baseSha}...${headSha}`) {
      if (accept === "application/vnd.github+json") return Promise.resolve(new Response(compareJson(options.reviewedMergeBase ?? baseSha, options.totalCommits ?? 1), { status: 200 }));
      return Promise.resolve(new Response(options.reviewed, { status: 200, headers: options.compareHeaders }));
    }
    if (url.pathname === `/repos/${REPO}/compare/${parents[0]}...${mergeSha}`) return Promise.resolve(new Response(options.delivered, { status: 200, headers: options.compareHeaders }));
    if (options.between !== undefined && url.pathname === `/repos/${REPO}/compare/${baseSha}...${parents[0]}`) {
      if (accept === "application/vnd.github+json") return Promise.resolve(new Response(compareJson(options.betweenMergeBase ?? baseSha, 1), { status: 200 }));
      return Promise.resolve(new Response(options.between, { status: 200, headers: options.compareHeaders }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return { read: readDeliveredDecision(() => Promise.resolve(token), fetchMock, message => diagnostics.push(String(message))), requests, diagnostics };
}

const fileDiff = (path: string, startLine: number, replacement = "const mode = 'reviewed';", mode = "100644") => {
  const tab = path.includes(" ") ? "\t" : "";
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 ${mode}\n--- a/${path}${tab}\n+++ b/${path}${tab}\n@@ -${startLine},7 +${startLine},7 @@\n // block start\n function check() {\n   const ready = true;\n-  const mode = 'old';\n+  ${replacement}\n   return ready;\n }\n // block end\n`;
};

void test("rejects a moved edit from line 4 to line 24 with identical surrounding context", async () => {
  assert.deepEqual(DELIVERY_APP_PERMISSIONS, { contents: "read" });
  const { read, requests } = createReader({ reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 21) });
  assert.equal(await read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, new AbortController().signal), false);
  assert.equal(requests.length, 4);
});

void test("rejects an edited merge with identical file paths and unchanged line counts", async () => {
  const signal = new AbortController().signal;
  const edited = createReader({ reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1, "const mode = 'tampered';") });
  assert.equal(await edited.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  assert.equal(edited.requests.length, 4);

  const wrongSecondParent = createReader({ parents: [BASE, OTHER], reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) });
  assert.equal(await wrongSecondParent.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  assert.equal(wrongSecondParent.requests.length, 1);

  const validTwoParent = createReader({ parents: [BASE, HEAD], reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) });
  assert.equal(await validTwoParent.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  assert.equal(validTwoParent.requests.length, 4);
});

void test("rejects file mode mismatches while accepting matching modes, edited renames, and spaced paths", async () => {
  const signal = new AbortController().signal, reviewed = fileDiff("src/policy.ts", 1);
  assert.equal(await createReader({ reviewed, delivered: fileDiff("src/policy.ts", 1, "const mode = 'reviewed';", "100755") }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
  const explicitMismatch = reviewed.replace("index 1111111..2222222 100644", "old mode 100644\nnew mode 100755\nindex 1111111..2222222");
  assert.equal(await createReader({ reviewed, delivered: explicitMismatch }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);

  const editedRename = [
    "diff --git a/bin/tool.sh b/bin/tool.sh", "old mode 100644", "new mode 100755",
    "diff --git a/src/old.ts b/src/new.ts", "similarity index 80%", "rename from src/old.ts", "rename to src/new.ts",
    "index 1111111..2222222 100644", "--- a/src/old.ts", "+++ b/src/new.ts", "@@ -1 +1 @@", "-old", "+new", "",
  ].join("\n");
  assert.equal(await createReader({ commitFiles: 2, reviewed: editedRename, delivered: editedRename }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 2, signal), true);

  const spaced = fileDiff("src/my policy.ts", 1);
  assert.equal(await createReader({ reviewed: spaced, delivered: spaced }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  assert.equal(await createReader({ reviewed: spaced, delivered: fileDiff("src/my policy.ts", 1, "const mode = 'tampered';") }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
});

void test("accepts a valid hunk shift from an earlier base-to-parent insertion and rejects wrong shifts", async () => {
  const signal = new AbortController().signal;
  const between = [
    "diff --git a/src/policy.ts b/src/policy.ts", "index 1111111..aaaaaaa 100644", "--- a/src/policy.ts", "+++ b/src/policy.ts",
    "@@ -2,6 +2,9 @@", " line 2", " line 3", " line 4", "+added 1", "+added 2", "+added 3", " line 5", " line 6", " line 7", "",
  ].join("\n");
  const validShift = createReader({ parents: [PARENT], reviewed: fileDiff("src/policy.ts", 20), between, delivered: fileDiff("src/policy.ts", 23) });
  assert.equal(await validShift.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  assert.equal(validShift.requests.length, 6);

  const unrelatedMainNoise = "diff --git a/docs/old.md b/docs/new.md\nsimilarity index 100%\nrename from docs/old.md\nrename to docs/new.md\n" +
    "diff --git a/vendor/sub b/vendor/sub\nindex 1111111..2222222 160000\n--- a/vendor/sub\n+++ b/vendor/sub\n@@ -1 +1 @@\n-Subproject commit 1\n+Subproject commit 2\n" +
    `diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"\nindex 1111111..2222222 100644\n@@ -1 +1 @@\n-a\n+b\n${between}`;
  assert.equal(await createReader({ parents: [PARENT], reviewed: fileDiff("src/policy.ts", 20), between: unrelatedMainNoise, delivered: fileDiff("src/policy.ts", 23) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);
  const reviewedMainRename = "diff --git a/src/policy.ts b/src/moved.ts\nsimilarity index 100%\nrename from src/policy.ts\nrename to src/moved.ts\n";
  assert.equal(await createReader({ parents: [PARENT], reviewed: fileDiff("src/policy.ts", 20), between: reviewedMainRename, delivered: fileDiff("src/policy.ts", 20) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const spacedPrefixNoise = "diff --git a/LICENSE Apache-2.0 b/LICENSE Apache-2.1\nsimilarity index 100%\nrename from LICENSE Apache-2.0\nrename to LICENSE Apache-2.1\n" +
    "diff --git a/x b/LICENSE b/x b/LICENSE\nindex 1111111..2222222 160000\n--- a/x b/LICENSE\t\n+++ b/x b/LICENSE\t\n@@ -1 +1 @@\n-Subproject commit 1\n+Subproject commit 2\n";
  assert.equal(await createReader({ parents: [PARENT], reviewed: fileDiff("LICENSE", 1), between: spacedPrefixNoise, delivered: fileDiff("LICENSE", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), true);

  const wrongShift = createReader({ parents: [PARENT], reviewed: fileDiff("src/policy.ts", 20), between, delivered: fileDiff("src/policy.ts", 24) });
  assert.equal(await wrongShift.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), false);
});

void test("accepts PR #1683 compose.ts shift from line 3085 to 3091 under base advancement", async () => {
  const signal = new AbortController().signal;
  const composeReviewed = [
    "diff --git a/packages/sidecar/src/compose.ts b/packages/sidecar/src/compose.ts", "index 7a81d89bf8..95e0db5468 100644",
    "--- a/packages/sidecar/src/compose.ts", "+++ b/packages/sidecar/src/compose.ts",
    "@@ -48,7 +48,7 @@ import { configuredPageOrigin } from '@cairn/contract/config';",
    " import { SERVER_LOCK_COMMAND } from '@cairn/host-service';", " import { readMoveRefusal } from '@cairn/contract/host-record';", " import { isLiveOperator } from './access/index.ts';",
    "-import { createHash, randomUUID } from 'node:crypto';", "+import { randomUUID } from 'node:crypto';",
    " import { rm } from 'node:fs/promises';", " import { dirname, join } from 'node:path';", " import { createMovePipe } from './move-pipe.ts';",
    "@@ -3085,7 +3087,7 @@ async function composeStartedSidecar(",
    "         gatewayRecordWatch()?.close();", "         // A lookup may outlast shutdown.", "         trackedWork.stopLookups();",
    "-        const decisionReadingsStopped = decisionCompliance.stop();", "+        const decisionReadingsStopped = Promise.all([decisionCompliance.stop(), drainWithin(pullCompliance.stop(), options.drainTimer)]);",
    "         openPullsLoop?.stop();", "         lookupsStopping.abort();", "         laneAutoClose?.close();", "",
  ].join("\n");
  const baseToParent = [
    "diff --git a/docs/unrelated.png b/docs/unrelated.png", "new file mode 100644", "index 0000000..1111111", "Binary files /dev/null and b/docs/unrelated.png differ",
    "diff --git a/packages/sidecar/src/compose.ts b/packages/sidecar/src/compose.ts", "index 7a81d89bf8..481c69304e 100644",
    "--- a/packages/sidecar/src/compose.ts", "+++ b/packages/sidecar/src/compose.ts",
    "@@ -239,7 +239,7 @@ import {", " import { PaneRecentReader } from './pane-recent/index.ts';", " import { SessionListReader } from './session-list/index.ts';",
    " import { agentCommandDisposition } from './agent-command.ts';", "-import { agentMessageDisposition } from './agent-message.ts';", "+import { agentMessageDisposition, orchestratorWakeRecipients } from './agent-message.ts';",
    " import { agentCompactDisposition } from './compact-press.ts';", " import { agentRestartsDisposition } from './agent-restarts.ts';", " import { laneCopiesDisposition } from './lane-copies-read.ts';",
    "@@ -3028,6 +3028,12 @@ async function composeStartedSidecar(", "   }));", "   const inboxWake = startAfterOpen(() => directorInboxWake({", "     inbox, asks, feed: consumer,",
    "+    ...(configuredUplink === undefined ? {} : { orchestrators: {", "+      inbox: inbox.hostInbox,", "+      recipients: () => orchestratorWakeRecipients(messageRouting, senderIdentity),", "+      onChange: listener => inbox.onHostInboxChange(listener),", "+      requireIdleComposerFor: nodeId => uplink?.requireIdleComposerFor(nodeId) === true,", "+    } }),",
    "     director: () => directorNoticeTarget(consumer, readDesignatedDirector()),", "     authority: machineAuthority, leases, input: inputHandler,", "     isConnected: nodeId => uplink?.hasControlLeg(nodeId) === true,", "",
  ].join("\n");
  const composeDelivered = composeReviewed.replace("index 7a81d89bf8..95e0db5468 100644", "index 481c69304e..513e8cb114 100644").replace("@@ -3085,7 +3087,7 @@", "@@ -3091,7 +3093,7 @@");
  const valid = createReader({ baseSha: PR1683.base, headSha: PR1683.head, parents: [PR1683.parent], mergeSha: PR1683.merge, totalCommits: 10, reviewed: composeReviewed, between: baseToParent, delivered: composeDelivered });
  assert.equal(await valid.read(REPO, { head: PR1683.head, merge: PR1683.merge }, PR1683.base, 1, signal), true);
  assert.equal(valid.requests.length, 6);
});

void test("returns undefined for multi-commit rebase-and-merge, mergeBase mismatch, and split renames", async () => {
  const signal = new AbortController().signal;
  const twoFileReviewed = `${fileDiff("src/a.ts", 1)}${fileDiff("src/b.ts", 1)}`;
  assert.equal(await createReader({ parents: [PARENT], totalCommits: 2, commitFiles: 1, reviewed: twoFileReviewed, between: fileDiff("src/a.ts", 1), delivered: fileDiff("src/b.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 2, signal), undefined);
  assert.equal(await createReader({ parents: [PARENT], totalCommits: 2, commitFiles: 1, reviewed: fileDiff("src/a.ts", 1, "const mode = 'commit-2';"), between: fileDiff("src/a.ts", 20, "const mode = 'commit-1';"), delivered: fileDiff("src/a.ts", 1, "const mode = 'only-commit-2';") }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  assert.equal(await createReader({ reviewedMergeBase: OTHER, reviewed: fileDiff("src/a.ts", 1), delivered: fileDiff("src/a.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(await createReader({ parents: [PARENT], betweenMergeBase: OTHER, reviewed: fileDiff("src/a.ts", 1), between: "", delivered: fileDiff("src/a.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const renamedReviewed = "diff --git a/src/old.ts b/src/new.ts\nsimilarity index 70%\nrename from src/old.ts\nrename to src/new.ts\nindex 1111111..2222222 100644\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const splitDelivered = "diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\nindex 3333333..0000000\n--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\ndiff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+new\n";
  assert.equal(await createReader({ parents: [BASE], commitFiles: 2, reviewed: renamedReviewed, delivered: splitDelivered }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
});

void test("returns undefined for overlapping base edits, binary diffs, oversized diffs, pagination headers, missing tokens, and sanitized errors", async () => {
  const signal = new AbortController().signal;
  assert.equal(await createReader({ parents: [PARENT], reviewed: fileDiff("src/policy.ts", 10), between: fileDiff("src/policy.ts", 11, "const mode = 'base';"), delivered: fileDiff("src/policy.ts", 10) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const binary = "diff --git a/assets/logo.png b/assets/logo.png\nindex 1111111..2222222 100644\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";
  assert.equal(await createReader({ reviewed: binary, delivered: binary }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  const pureBinaryRename = "diff --git a/assets/old.png b/assets/new.png\nsimilarity index 100%\nrename from assets/old.png\nrename to assets/new.png\n";
  assert.equal(await createReader({ reviewed: pureBinaryRename, delivered: pureBinaryRename }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const oversized = fileDiff("src/policy.ts", 1, `const pad = '${"x".repeat(512 * 1024)}';`);
  assert.equal(await createReader({ reviewed: oversized, delivered: oversized }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const link = { link: `<${GITHUB_API_ORIGIN}/next>; rel="next"` };
  assert.equal(await createReader({ commitHeaders: link, reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(await createReader({ compareHeaders: link, reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const missingToken = createReader({ token: { kind: "no-app" }, reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) });
  assert.equal(await missingToken.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(missingToken.requests.length, 0);

  const truncated = fileDiff("src/policy.ts", 1).replace(" // block end\n", "");
  assert.equal(await createReader({ reviewed: truncated, delivered: truncated }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.equal(await createReader({ parents: [BASE, HEAD, OTHER], reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) }).read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);

  const failed = createReader({ failFetch: new TypeError("secret-token-value"), reviewed: fileDiff("src/policy.ts", 1), delivered: fileDiff("src/policy.ts", 1) });
  assert.equal(await failed.read(REPO, { head: HEAD, merge: MERGE }, BASE, 1, signal), undefined);
  assert.deepEqual(failed.diagnostics, ["Design decision delivery read failed: TypeError"]);
});

void test("distinguishes temporary delivery failures from permanent unreadable outcomes", async () => {
  const signal = new AbortController().signal, token = { kind: "token" as const, token: "app-token", expiresAt: "2027-01-01T00:00:00Z" };
  const check = (fetchMock: typeof fetch, repoToken: RepositoryToken = token, abort = signal) =>
    readDeliveredDecisionVerdict(() => Promise.resolve(repoToken), fetchMock)(REPO, { head: HEAD, merge: MERGE }, BASE, 1, abort);
  for (const status of [429, 500, 503]) assert.equal(await check(() => Promise.resolve(new Response("retry", { status }))), "temporary");
  const aborted = new AbortController(); aborted.abort();
  assert.deepEqual([
    await check(() => Promise.reject(new TypeError("socket closed"))),
    await check(() => Promise.reject(new Error("unused")), token, aborted.signal),
    await check(() => Promise.reject(new Error("unused")), { kind: "unverified" }),
    await check(() => Promise.resolve(new Response("missing", { status: 404 }))),
    await check(() => Promise.reject(new Error("unused")), { kind: "no-app" }),
    await check(() => Promise.resolve(new Response("{bad json", { status: 200 }))),
  ], ["temporary", "temporary", "temporary", "unreadable", "unreadable", "unreadable"]);
});
