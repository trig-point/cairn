import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { acquireFileLineEvidence, collectEvidence, type EvidenceFinding } from "../src/judge-evidence.ts";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { executeSubscriptionJudgeRound } from "../src/judge-execution.ts";
import { subscriptionJudgeIdentity } from "../src/judge-identity-node.ts";
import { provisionReviewAdmission, ReviewAdmission } from "../src/review-admission/admission.ts";
import { inspectReviewProcess, reviewProcessCensus } from "../src/review-admission/calibration-processes.ts";
import { reviewLauncherFingerprint } from "../src/review-launcher.ts";
import { checkoutGit } from "../src/seat-checkout.ts";
import { bindPaidLaunch, DRAIN_MS, runReviewPreparation, type SeatLaunchRecord, type SeatProcessGate } from "../src/seat-cli-process.ts";
import { verifyEvidenceIndex, type EvidenceGit } from "../src/judge-evidence-checkout.ts";
import { createCredentialDirectory, writeOwnerCredential } from "../src/credential-owner-files.ts";
import { bindSeatLaunch, openSeatTransport, SeatRequestNotSent } from "../src/seat-transport.ts";

const revision = "a".repeat(40);
const blobId = "b".repeat(40);
const file = "src/[review].ts";
const bytes = Buffer.from("one\r\ntwo\n");
const finding = { id: "finding", anchors: [{ file, line: 2 }, { file, line: 3 }] };
const regularTree = (path: string, size = bytes.length) => Buffer.from(`100644 blob ${blobId}       ${size}\t${path}\0`);

function checkout(git: EvidenceGit, verify = () => Promise.resolve(), signal = new AbortController().signal) {
  return { git, verify, signal };
}

function checks(result: Awaited<ReturnType<typeof collectEvidence>>) {
  const [outcome] = result;
  assert.equal(outcome?.status, "recorded");
  return outcome.record.checks;
}

void test("counts committed line bytes and retains ordered unique checks", async () => {
  let blobReads = 0;
  const padded = `${file} `;
  const reader = checkout((args, limit, input) => {
    if (args[0] === "ls-tree") {
      assert.deepEqual(args.slice(args.indexOf(revision)), [revision, "--", "src", file, padded]);
      return Promise.resolve(Buffer.concat([Buffer.from(`040000 tree ${blobId} -\tsrc\0`), regularTree(file)]));
    }
    assert.deepEqual(args, ["cat-file", "--batch"]);
    assert.equal(input, blobId + "\n");
    assert(limit < 6 * 1024 * 1024);
    blobReads++;
    return Promise.resolve(Buffer.concat([Buffer.from(`${blobId} blob ${bytes.length}\n`), bytes, Buffer.from("\n")]));
  });
  const results = await collectEvidence([{ ...finding, anchors: [...finding.anchors, { file, line: 2 }, { file: padded }] },
    { ...finding, id: "other" }], revision, reader);
  assert.equal(blobReads, 1);
  assert.deepEqual(checks(results), [
    { kind: "file", file, line: null, symbol: null, status: "present", reason: null },
    { kind: "line", file, line: 2, symbol: null, status: "present", reason: null },
    { kind: "line", file, line: 3, symbol: null, status: "absent", reason: "cited line does not exist" },
    { kind: "file", file: padded, line: null, symbol: null, status: "absent", reason: "cited file does not exist" },
  ]);
});

void test("distinguishes missing symlink and oversized evidence", async () => {
  const reader = checkout(args => {
    assert.equal(args[0], "ls-tree");
    assert(args.includes("link"));
    return Promise.resolve(Buffer.concat([regularTree("too-large", 5 * 1024 * 1024 + 1), Buffer.from(`120000 blob ${blobId} 6\tlink\0`)]));
  });
  const anchors = ["missing", "link/inside", "too-large"].map(file => ({ file, line: 1 }));
  const result = await collectEvidence([{ id: "finding", anchors }], revision, reader);
  assert.deepEqual(checks(result).map(check => [check.kind, check.file, check.status]), [
    ["file", "missing", "absent"], ["line", "missing", "unverifiable"],
    ["file", "link/inside", "unverifiable"], ["line", "link/inside", "unverifiable"],
    ["file", "too-large", "present"], ["line", "too-large", "unverifiable"],
  ]);
});

/** A fake Git over committed files: `ls-tree` lists the asked paths, `cat-file` fails as a whole if one object is bad. */
function committed(files: Record<string, { mode?: string; text?: string; size?: number; broken?: boolean; badRow?: boolean }>, starts: string[] = []) {
  const entries = Object.entries(files).map(([path, value], index) => ({ path, mode: "100644", text: "one\n", ...value,
    id: (index + 1).toString(16).padStart(40, "0") }));
  return checkout((args, _limit, input) => {
    starts.push(args[0]!);
    if (args[0] === "ls-tree") {
      const asked = args.slice(args.indexOf("--") + 1);
      return Promise.resolve(Buffer.from(entries.filter(entry => asked.includes(entry.path)).map(({ path, mode, id, text, size, badRow }) => {
        const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
        const bytes = type === "blob" ? size ?? Buffer.byteLength(text) : "-";
        return `${mode} ${badRow ? "tree" : type} ${id} ${bytes}\t${path}\0`;
      }).join("")));
    }
    return Promise.resolve(Buffer.concat(input!.trim().split("\n").map(id => {
      const entry = entries.find(candidate => candidate.id === id)!;
      return Buffer.from(entry.broken ? `${id} missing\n` : `${id} blob ${Buffer.byteLength(entry.text)}\n${entry.text}\n`);
    })));
  });
}

void test("17 findings in many files start Git no more often than 2 findings do", async () => {
  const gitStarts = async (count: number) => {
    const names = Array.from({ length: count }, (_value, index) => `dir${index}/file${index}.ts`);
    const files = Object.fromEntries(names.flatMap((name, index) => [[`dir${index}`, { mode: "040000" }], [name, {}]]));
    const starts: string[] = [];
    const results = await collectEvidence(names.map(name => ({ id: name, anchors: [{ file: name, line: 1 }] })), revision, committed(files, starts));
    assert(results.every(result => result.status === "recorded" && result.record.checks.every(check => check.status === "present")));
    return starts;
  };
  assert.deepEqual(await gitStarts(2), ["ls-tree", "cat-file"]);
  assert.deepEqual(await gitStarts(17), ["ls-tree", "cat-file"]);
});

void test("one bad cited path keeps its own answer and leaves every other path's answer alone", async () => {
  const reader = committed({
    good: {}, empty: { text: "" }, link: { mode: "120000" }, module: { mode: "160000" }, folder: { mode: "040000" },
    large: { size: 5 * 1024 * 1024 + 1 }, unreadable: { broken: true }, garbled: { badRow: true },
  });
  const expected = [
    ["good", "present", "present"], ["empty", "present", "absent"], ["missing", "absent", "unverifiable"],
    ["link", "unverifiable", "unverifiable"], ["module", "unverifiable", "unverifiable"], ["link/below", "unverifiable", "unverifiable"],
    ["module/below", "unverifiable", "unverifiable"], ["folder", "absent", "unverifiable"], ["large", "present", "unverifiable"],
    ["unreadable", "present", "unverifiable"], ["garbled", "unverifiable", "unverifiable"],
  ];
  const result = await collectEvidence([{ id: "finding", anchors: expected.map(([file]) => ({ file: file!, line: 1 })) }], revision, reader);
  const answers = checks(result);
  assert.deepEqual(expected.map(([file]) => [file, ...answers.filter(check => check.file === file).map(check => check.status)]), expected);
});

void test("real Git: a folder cited with a file inside it keeps both answers, and a failed batch is named and read singly",
  { skip: process.platform !== "darwin" && process.platform !== "linux", timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "batched-evidence-")));
    context.after(() => rmSync(repo, { recursive: true, force: true }));
    const deadline = Date.now() + readTestTimeout();
    const git = (args: string[]) => checkoutGit(repo, deadline, args);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/a.ts"), "one\n");
    writeFileSync(join(repo, "src/b.ts"), "two\n");
    await git(["init", "-q", "--template="]);
    await git(["add", "-A"]);
    await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Evidence"]);
    const head = await git(["rev-parse", "HEAD"]);
    const written = context.mock.method(process.stderr, "write", () => true);
    let batches = 0;
    const reader = checkout((args, limit, input) => {
      if (args[0] === "cat-file" && ++batches === 1) return Promise.reject(new Error("batch refused"));
      return runReviewPreparation({ command: "git", args, cwd: repo, limit, ...(input === undefined ? {} : { input }) },
        context.signal, start => Promise.resolve(start(() => {})));
    });
    const result = await collectEvidence([{ id: "finding", anchors: ["src", "src/a.ts", "src/b.ts"].map(file => ({ file, line: 1 })) }], head, reader);
    const said = written.mock.calls.map(call => String(call.arguments[0])).join("");
    written.mock.restore();
    assert.deepEqual(checks(result).map(check => [check.file, check.kind, check.status]), [
      ["src", "file", "absent"], ["src", "line", "unverifiable"], ["src/a.ts", "file", "present"], ["src/a.ts", "line", "present"],
      ["src/b.ts", "file", "present"], ["src/b.ts", "line", "present"],
    ]);
    assert.equal(checks(result)[0]?.reason, "cited path is not a file");
    assert.equal(batches, 3);
    assert.match(said, /read one at a time: batch refused/u);
  });

void test("refuses malformed anchors and empty findings without reading Git objects", async () => {
  const invalid: EvidenceFinding[] = [{ id: "empty" }, { id: "invalid-line", anchors: [{ file, line: 0 }] },
    ...["../escape", ".git/config", "C:abc", "dir/", "dir//path"].map(path => ({ id: path, anchors: [{ file: path }] }))];
  const results = await collectEvidence(invalid, revision, checkout(() => { assert.fail("unexpected read"); }));
  assert.deepEqual(results.map(result => result.status), invalid.map(() => "failed"));
  assert.match(JSON.stringify(results), /zero checks/u);
  assert.match(JSON.stringify(results), /positive integer/u);
  assert.match(JSON.stringify(results), /repository-relative/u);
});

void test("invalidates every record when the final checkout verification fails", async () => {
  let verifications = 0;
  const input = { id: "file-only", anchors: [{ file }] };
  const reader = checkout(() => Promise.resolve(regularTree(file)), () => {
    return ++verifications === 2 ? Promise.reject(new Error("HEAD moved")) : Promise.resolve();
  });
  const result = await collectEvidence([input, { ...input, id: "other" }], revision, reader);
  for (const outcome of result) {
    assert.equal(outcome.status, "failed");
    assert.match(outcome.reason, /HEAD moved/u);
    assert.equal(outcome.checks[0]?.status, "present");
    assert(!("record" in outcome));
  }
});

void test("aborted acquisition discards records after an object read", async () => {
  const controller = new AbortController();
  const reader = checkout(() => {
    controller.abort(new Error("judge cancelled"));
    return Promise.resolve(regularTree(file));
  }, undefined, controller.signal);
  const result = await collectEvidence([{ id: "file-only", anchors: [{ file }] }], revision, reader);
  assert.deepEqual(result.map(outcome => outcome.status), ["failed"]);
  assert.match(JSON.stringify(result), /judge cancelled/u);
});

void test("refuses duplicate finding IDs and symbolic revisions before opening a checkout", async () => {
  const gate = () => { assert.fail("unexpected Git launch"); };
  const signal = new AbortController().signal;
  const args = { repoRoot: process.cwd(), revision, findings: [finding, finding], signal, gate, unverifiedDrain: () => {} };
  assert.match(JSON.stringify(await acquireFileLineEvidence(args)), /duplicate findings/u);
  assert.match(JSON.stringify(await acquireFileLineEvidence({ ...args, revision: "HEAD", findings: [finding] })), /full recorded commit/u);
});

void test("rejects hidden staged sparse and gitlink entries before status", () => {
  assert.doesNotThrow(() => verifyEvidenceIndex(Buffer.from(`H 100644 ${blobId} 0\tfile\0`)));
  for (const entry of [`h 100644 ${blobId} 0`, `S 100644 ${blobId} 0`, `H 100644 ${blobId} 1`,
    `H 040000 ${blobId} 0`, `H 160000 ${blobId} 0`]) {
    assert.throws(() => verifyEvidenceIndex(Buffer.from(`${entry}\tfile\0`)), /unsupported index/u);
  }
  assert.throws(() => verifyEvidenceIndex(Buffer.from(`H 100644 ${blobId} 0\tfile`)), /incomplete/u);
});

void test("paid judge evidence, a paid preparation and a paid transport launch commit native births, and both kinds of preparation run",
  { skip: process.platform !== "darwin" && process.platform !== "linux", timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paid-evidence-")));
    const directory = join(root, "admission");
    const service = { directory, nodeId: "evidence", uid: process.geteuid!() };
    await provisionReviewAdmission(service.nodeId, directory);
    const database = new DatabaseSync(join(directory, "admission.sqlite"));
    context.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
    const deadline = Date.now() + readTestTimeout();
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (args: string[]) => checkoutGit(repo, deadline, args);
    await git(["init", "-q", "--template="]);
    await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Evidence"]);
    const revision = await git(["rev-parse", "HEAD"]);
    const script = join(root, "seat.cjs");
    const { role } = subscriptionJudgeIdentity;
    writeFileSync(script, `
      if (process.argv.includes("--version")) console.log("2.1.330 (Claude Code)");
      else if (process.argv.includes("auth")) console.log(JSON.stringify({ loggedIn: true, authMethod: ["claude", "ai"].join("."), apiProvider: "firstParty" }));
    `, { mode: 0o700 });
    const fixture = { kind: "controlled-fixture" as const, role, uid: service.uid, script, scriptFingerprint: reviewLauncherFingerprint(script),
      fingerprint: reviewLauncherFingerprint(realpathSync(process.execPath)) };
    const window = { now: () => 0, executeUntil: readTestTimeout(), drainUntil: readTestTimeout() + DRAIN_MS,
      schedule: () => () => {}, launchUntil: () => readTestTimeout() };
    const receipts = database.prepare("SELECT pid,birth,stamp FROM launches ORDER BY id");
    const run = (id: string, work: Parameters<typeof ReviewAdmission.runPaid<unknown>>[5]) =>
      ReviewAdmission.runPaid(service, id, "fixture:fixture", window, context.signal, work);
    const rows = reviewProcessCensus("launch").after;
    const ancestors = new Set([1]);
    for (let pid = process.pid; pid > 1 && !ancestors.has(pid); pid = rows.find(row => row.pid === pid)?.parentPid ?? 0) ancestors.add(pid);
    let currentPid: number | undefined;
    let evidenceReceipts = 0;
    const result = await run("evidence", permit => permit.supervise((gate, unverifiedDrain, signal, executionFinished) =>
      executeSubscriptionJudgeRound({ roundKey: "fixture", targetRef: revision, findings: [] }, repo, () => "", {
        ...window, fixture, signal, unverifiedDrain, executionFinished,
        onPhase(phase) { if (phase === "evidence") evidenceReceipts = receipts.all().length; },
        readProcessRows(phase) {
          const child = phase === "drain" && currentPid ? inspectReviewProcess(currentPid) : undefined;
          return [...rows.filter(row => ancestors.has(row.pid)), ...(child ? [child] : [])];
        },
        gate: (start, launchRole) => gate(record => start(Object.assign((pid: number | undefined, birth?: string | null) => {
          const pending = receipts.all().at(-1);
          assert.equal(pending?.pid, null);
          record(pid, birth);
          currentPid = pid;
          if (pid) assert.deepEqual({ ...receipts.all().at(-1) }, { pid, birth: inspectReviewProcess(pid)?.birth, stamp: pending?.stamp });
        }, record.paid ? { paid: record.paid } : {})), launchRole),
      }).then(outcome => {
        assert.ok(evidenceReceipts >= 2 && receipts.all().length > evidenceReceipts);
        assert.ok(receipts.all().every(row => typeof row.pid === "number" && row.pid > 0 && typeof row.birth === "string"));
        return outcome;
      })));
    assert.equal((result as { ok: boolean }).ok, true, JSON.stringify(result));
    const output = join(root, "released");
    const preparation = { command: process.execPath, args: ["-e", 'require("node:fs").writeFileSync(process.argv[1], "released")', output],
      cwd: root, limit: 1_024 };
    const committedBirth = () => {
      const launch = receipts.all().at(-1);
      assert.ok(typeof launch?.pid === "number" && launch.pid > 0 && typeof launch.birth === "string" && launch.birth.length > 0,
        `expected a committed PID and native birth, got ${JSON.stringify(launch)}`);
    };
    await run("preparation", permit => permit.supervise(async (gate, _retain, signal) => {
      await runReviewPreparation(preparation, signal, gate);
      committedBirth();
      assert.equal(readFileSync(output, "utf8"), "released", "Paid preparation did not write the released file");
    }));
    rmSync(output);
    const offline = new URL("http://127.0.0.1:0/v1");
    const endpoint = new URL("/v1/chat/completions", offline);
    const route = { kind: "gateway" as const, baseUrl: offline.href,
      credentialHeaderFile: writeOwnerCredential(createCredentialDirectory(root), "gateway", endpoint, "fixture-only") };
    await run("transport", permit => permit.supervise(async (gate, unverifiedDrain, signal) => {
      await assert.rejects(openSeatTransport(route, endpoint, signal, gate, unverifiedDrain, true)(endpoint.href, { method: "POST", body: "{}" }),
        SeatRequestNotSent);
      committedBirth();
    }));
    const ordinary: SeatLaunchRecord = (pid, birth) => {
      assert.ok(pid && pid > 0);
      assert.equal(birth, undefined);
    };
    await runReviewPreparation(preparation, context.signal, start => Promise.resolve(start(ordinary)));
    assert.equal(readFileSync(output, "utf8"), "released", "Ordinary preparation did not write the released file");
  });

const posixOnly = { skip: process.platform !== "darwin" && process.platform !== "linux" };

void test("a paid preparation whose signal is already aborted records that no process started", posixOnly, async () => {
  const launches: [number | undefined, string | null | undefined][] = [];
  const record = Object.assign((pid: number | undefined, birth?: string | null) => { launches.push([pid, birth]); }, { paid: true as const });
  await assert.rejects(runReviewPreparation({ command: process.execPath, args: ["-e", ""], cwd: tmpdir(), limit: 16 },
    AbortSignal.abort(), start => Promise.resolve(start(record))));
  assert.deepEqual(launches, [[0, null]]);
});

void test("a paid seat transport launch leads its own session and commits its native birth before it reaches a stub endpoint", posixOnly, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paid-transport-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    request.resume();
    request.on("end", () => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"ok":true}'); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
  const endpoint = new URL("/v1/chat/completions", base);
  const route = { kind: "gateway" as const, baseUrl: base.href,
    credentialHeaderFile: writeOwnerCredential(createCredentialDirectory(root), "gateway", endpoint, "fixture-only") };
  const launches: { pid: number | undefined; birth: string | null | undefined; leader: boolean; inspected: string | undefined }[] = [];
  const record = Object.assign((pid: number | undefined, birth?: string | null) => {
    const row = pid ? inspectReviewProcess(pid) : undefined;
    launches.push({ pid, birth, leader: row !== undefined && row.session === pid && row.group === pid, inspected: row?.birth });
  }, { paid: true as const });
  const gate = (start => Promise.resolve(start(record))) as SeatProcessGate;
  const response = await openSeatTransport(route, endpoint, context.signal, gate, () => assert.fail("Unverified drain"), true)(
    endpoint.href, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(response.status, 200);
  assert.deepEqual(requests, ["/v1/chat/completions"]);
  assert.equal(launches.length, 1);
  const [launch] = launches;
  assert.ok(launch && typeof launch.pid === "number" && launch.pid > 0 && typeof launch.birth === "string" && launch.birth === launch.inspected &&
    launch.leader, `expected one session-leader launch with its native birth, got ${JSON.stringify(launches)}`);
});

void test("a paid launch with no PID records that no process started", () => {
  const launches: [number | undefined, string | null | undefined][] = [];
  const record = Object.assign((pid: number | undefined, birth?: string | null) => { launches.push([pid, birth]); }, { paid: true as const });
  const unusedBinding = (() => assert.fail("Bound a launch with no PID")) as unknown as Parameters<typeof bindPaidLaunch>[1];
  assert.equal(bindPaidLaunch(record, unusedBinding, undefined), undefined);
  assert.deepEqual(launches, [[0, null]]);
});

void test("a paid seat launch whose process census cannot bind it reports that nothing was sent", posixOnly, () => {
  const record = Object.assign(() => assert.fail("Recorded a launch that never started"), { paid: true as const });
  assert.throws(() => bindSeatLaunch(record, AbortSignal.abort()), SeatRequestNotSent);
});
