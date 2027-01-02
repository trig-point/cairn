import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { corpusRestartExit, createCorpusRestartReceipt, readCorpusRestartReceipt, validateCorpusRestartReceipt, type CorpusRestartEvidence } from "../src/corpus-restart-receipt.ts";
function evidence(): CorpusRestartEvidence {
  return { identity: { installIdentity: "install-digest", configPath: "/config", launchDigest: "launch-digest", environmentRevision: "revision",
    namespace: "/namespace", endpoint: join("/namespace/mcp-mux-muxd.ctl.sock"), expectedBundle: "server-build.mjs" },
  daemon: { preexisted: true, pid: 100, generation: "daemon-generation", unchanged: true },
  publication: { lockHeld: true, unchanged: true, releaseSlot: "/release", sourceSha: "source-sha", bundleName: "server-build.mjs",
    entryDevice: 1, entryInode: 2, bundleDigest: "bundle-digest" }, censusComplete: true,
  selected: [{ id: "original", oldGeneration: "old", oldPid: 101,
    replacement: { id: "original-r1", generation: "new", pid: 102, live: true, state: "READY", finalizationError: "" } }],
  retired: ["original"], exited: [], ready: ["original"], awaitingDemand: [], readinessIncomplete: [], outcomeUnknown: [], notAttempted: [], newAdmissions: [],
  canary: { passed: true, bundle: "server-build.mjs", id: "canary", cleanup: "absent" }, failures: [] };
}

void test("R8 independent caller truth table checks runner, bytes, version, shape and proof", async (context) => {
  const base = { ...evidence(), version: 1, exitCode: 0, failedStage: null, message: "Corpus server restarted. New sessions use the new build.", existingSessionsVerified: true };
  const zero = { ...base, selected: [], retired: [], ready: [], message: "no mux-managed owners", existingSessionsVerified: false };
  const exited = { ...base, ready: [], exited: ["original"], message: "no surviving mux-managed sessions", existingSessionsVerified: false };
  const cases: { name: string; exit: unknown; bytes: string | Uint8Array | null | undefined; accepted: boolean; sessions?: boolean; reason?: string }[] = [
    { name: "surviving ready client", exit: 0, bytes: JSON.stringify(base), accepted: true, sessions: true },
    { name: "zero owners", exit: 0, bytes: JSON.stringify(zero), accepted: true, sessions: false },
    { name: "all original clients exited", exit: 0, bytes: JSON.stringify(exited), accepted: true, sessions: false },
    ...[1, 2, 3, 4, undefined, null, "0", -1].map(exit => ({ name: `runner ${String(exit)}`, exit, bytes: JSON.stringify(base), accepted: false, reason: "Corpus runner failed" })),
    ...([[undefined, "Missing corpus receipt"], [null, "Missing corpus receipt"], ["", "Missing corpus receipt"], [" ", "Malformed corpus receipt"],
      ["{", "Malformed corpus receipt"], ["null", "Expected an object"], ["[]", "Expected an object"], ["{}", "Receipt fields differ"],
      [new Uint8Array([0xff]), "Malformed corpus receipt"]] as const).map(([bytes, reason]) => ({ name: `invalid bytes ${String(bytes)}`, exit: 0, bytes, accepted: false, reason })),
    ...([{ version: 2 }, { version: "1" }, { exitCode: 1 }, { exitCode: 2 }, { exitCode: 3 }, { exitCode: 4 }, { failedStage: "control" }]
      .map(change => ({ name: JSON.stringify(change), exit: 0, bytes: JSON.stringify({ ...base, ...change }), accepted: false, reason: "Incompatible or unsuccessful corpus receipt" }))),
    ...[
      { identity: null }, { daemon: null }, { publication: null }, { censusComplete: false }, { outcomeUnknown: ["original"] },
      { notAttempted: ["original"] }, { awaitingDemand: ["original"] }, { readinessIncomplete: ["original"] }, { retired: [] },
      { ready: ["unknown"] }, { exited: ["original"] }, { selected: [...base.selected, ...base.selected] },
      { newAdmissions: ["original"] }, { existingSessionsVerified: false }, { message: "done" },
      { daemon: { ...base.daemon!, preexisted: false } }, { daemon: { ...base.daemon!, unchanged: false } },
      { publication: { ...base.publication!, lockHeld: false } }, { publication: { ...base.publication!, unchanged: false } },
      { publication: { ...base.publication!, bundleName: "old-build" } }, { identity: { ...base.identity!, endpoint: "/wrong/socket" } },
      { canary: { ...base.canary, passed: false } },
      { canary: { ...base.canary, bundle: "wrong-build" } }, { canary: { ...base.canary, id: null } },
      { canary: { ...base.canary, cleanup: "pending" } }, { canary: { ...base.canary, cleanup: "failed" } },
      { failures: [{ stage: "earlier", exitCode: 1 }] }, { failures: [{ stage: "earlier", exitCode: 3 }] },
      { failures: [{ stage: "earlier", exitCode: 4 }] }]
      .map(change => ({ name: JSON.stringify(change), exit: 0, bytes: JSON.stringify({ ...base, ...change }), accepted: false })),
    ...[{ environment: { TOKEN: "fixture" } }, { identity: { ...base.identity!, environment: {} } }].map(change => ({
      name: JSON.stringify(change), exit: 0, bytes: JSON.stringify({ ...base, ...change }), accepted: false, reason: "Receipt fields differ" })),
    { name: "malformed failure exit", exit: 0, bytes: JSON.stringify({ ...base, failures: [{ stage: "earlier", exitCode: "1" }] }), accepted: false, reason: "Invalid receipt field: exitCode" },
    { name: "duplicate ready IDs", exit: 0, bytes: JSON.stringify({ ...base, ready: ["original", "original"] }), accepted: false, reason: "Invalid receipt IDs: ready" },
    ...[{ generation: "old" }, { live: false }, { pid: 0 }, { pid: "102" }, { state: "CACHE_ONLY" }, { state: "MATERIALIZING" },
      { state: "FINALIZING" }, { state: "FINALIZE_BLOCKED" }, { finalizationError: "blocked" }, { state: "unknown" }].map(change => ({
      name: `replacement ${JSON.stringify(change)}`, exit: 0, bytes: JSON.stringify({ ...base,
        selected: [{ ...base.selected[0]!, replacement: { ...base.selected[0]!.replacement!, ...change } }] }), accepted: false, reason: "pid" in change && typeof change.pid === "string" ? "Invalid receipt field: pid" : "Inconsistent corpus receipt" })),
    { name: "zero owners claiming sessions", exit: 0, bytes: JSON.stringify({ ...zero, existingSessionsVerified: true }), accepted: false },
    { name: "exited clients claiming sessions", exit: 0, bytes: JSON.stringify({ ...exited, existingSessionsVerified: true }), accepted: false },
    { name: "zero owners claiming updated", exit: 0, bytes: JSON.stringify({ ...zero, message: "Corpus server restarted. New sessions use the new build." }), accepted: false },
    { name: "exited clients claiming updated", exit: 0, bytes: JSON.stringify({ ...exited, message: "Corpus server restarted. New sessions use the new build." }), accepted: false },
  ];
  for (const field of Object.keys(base)) {
    const missing: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, base); delete missing[field];
    cases.push({ name: `missing ${field}`, exit: 0, bytes: JSON.stringify(missing), accepted: false, reason: "Receipt fields differ" });
  }
  for (const [field, nested] of Object.entries({ identity: base.identity, daemon: base.daemon, publication: base.publication, canary: base.canary })) {
    for (const key of Object.keys(nested!)) {
      const missing = Object.assign(Object.create(null) as Record<string, unknown>, nested); delete missing[key];
      cases.push({ name: `missing ${field}.${key}`, exit: 0, bytes: JSON.stringify({ ...base, [field]: missing }), accepted: false, reason: "Receipt fields differ" });
    }
    for (const malformed of [[], false, "", {}]) cases.push({ name: `malformed ${field} ${JSON.stringify(malformed)}`, exit: 0,
      bytes: JSON.stringify({ ...base, [field]: malformed }), accepted: false, reason: typeof malformed === "object" && !Array.isArray(malformed) ? "Receipt fields differ" : "Expected an object" });
  }
  for (const change of [{ canary: { ...base.canary, id: "original" } }, { canary: { ...base.canary, id: "original-r1" } },
    { newAdmissions: ["original-r1"] }, { selected: [{ ...base.selected[0]!, replacement: null }] }]) {
    cases.push({ name: `inconsistent ${JSON.stringify(change)}`, exit: 0, bytes: JSON.stringify({ ...base, ...change }), accepted: false });
  }
  for (const entry of cases) {
    await context.test(entry.name, () => {
      const result = validateCorpusRestartReceipt(entry.exit, entry.bytes);
      assert.equal(result.ok, entry.accepted);
      if (result.ok) assert.equal(result.value.existingSessionsVerified, entry.sessions);
      else assert.equal(result.reason, entry.reason ?? "Inconsistent corpus receipt");
    });
  }
  await context.test("accepts exact decimal file ids beyond MAX_SAFE_INTEGER", () => {
    const exact = { ...base, publication: { ...base.publication!, entryDevice: "1", entryInode: "6917529027654773621" } };
    const result = validateCorpusRestartReceipt(0, JSON.stringify(exact));
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.publication?.entryInode, "6917529027654773621");
  });
  assert.equal(validateCorpusRestartReceipt(0, new TextEncoder().encode(JSON.stringify(base))).ok, true);
});

void test("R8 exit precedence preserves earlier failures and collected evidence", async (context) => {
  const base = evidence();
  const cases: { changes: Partial<CorpusRestartEvidence>; expected: number }[] = [
    { changes: {}, expected: 0 }, { changes: { awaitingDemand: ["original"], ready: [] }, expected: 3 },
    { changes: { readinessIncomplete: ["original"], ready: [] }, expected: 3 },
    { changes: { canary: { ...base.canary, passed: false, bundle: null } }, expected: 3 },
    { changes: { outcomeUnknown: ["original"], ready: [] }, expected: 1 }, { changes: { notAttempted: ["original"], ready: [] }, expected: 1 },
    { changes: { failures: [{ stage: "invocation", exitCode: 2 }] }, expected: 2 },
    { changes: { failures: [{ stage: "invocation", exitCode: 2 }], censusComplete: false }, expected: 2 },
    { changes: { failures: [{ stage: "invocation", exitCode: 2 }, { stage: "readiness", exitCode: 3 }], ready: [], awaitingDemand: ["original"] }, expected: 2 },
    { changes: { failures: [{ stage: "control", exitCode: 1 }, { stage: "readiness", exitCode: 3 }] }, expected: 1 },
    { changes: { failures: [{ stage: "readiness", exitCode: 3 }, { stage: "control", exitCode: 1 }] }, expected: 1 },
    { changes: { failures: [{ stage: "control", exitCode: 1 }, { stage: "publication", exitCode: 4 }] }, expected: 4 },
    { changes: { publication: { ...base.publication!, unchanged: false }, outcomeUnknown: ["original"] }, expected: 4 },
  ];
  for (const entry of cases) {
    await context.test(`exit ${entry.expected}: ${JSON.stringify(entry.changes)}`, () => {
    const input = { ...base, ...entry.changes };
    const receipt = createCorpusRestartReceipt(input);
    assert.equal(corpusRestartExit(input), entry.expected);
    assert.equal(receipt.exitCode, entry.expected);
    assert.deepEqual(receipt.selected, input.selected);
    assert.deepEqual(receipt.failures, input.failures);
    assert.deepEqual(receipt.outcomeUnknown, input.outcomeUnknown);
    assert.equal(receipt.failedStage === null, entry.expected === 0);
    if (entry.expected !== 0) assert.equal(receipt.existingSessionsVerified, false);
    });
  }
  const zero = createCorpusRestartReceipt({ ...base, selected: [], retired: [], ready: [] });
  assert.equal(zero.message, "no mux-managed owners"); assert.equal(zero.existingSessionsVerified, false);
  assert.equal(createCorpusRestartReceipt({ ...base, selected: [], retired: [], ready: [], daemon: null }).exitCode, 1);
  const reset = createCorpusRestartReceipt({ ...base, identity: null, daemon: null, publication: null, censusComplete: false });
  assert.equal(reset.exitCode, 1); assert.equal(validateCorpusRestartReceipt(0, JSON.stringify(reset)).ok, false);
  assert.equal(createCorpusRestartReceipt(base).exitCode, 0);
});

void test("R8 receipt construction excludes ambient fields and refuses nested credentials", () => {
  const base = evidence();
  const receipt = createCorpusRestartReceipt({ ...base, environment: { PASSWORD: "fixture-only" } } as CorpusRestartEvidence);
  assert.equal(Object.hasOwn(receipt, "environment"), false);
  assert.doesNotMatch(JSON.stringify(receipt), /fixture-only/u);
  assert.throws(() => createCorpusRestartReceipt({ ...base, identity: { ...base.identity!, environment: {} } } as CorpusRestartEvidence), /Receipt fields differ/u);
});

void test("R8 a saved receipt of any outcome reads back unchanged, and a tampered one is refused (red: the reader did not exist, and an edited exit code passed)", () => {
  const waiting = { ...evidence(), ready: [], awaitingDemand: ["original"] };
  const refused = { ...evidence(), failures: [{ stage: "retirement", exitCode: 1 as const }] };
  for (const input of [evidence(), waiting, refused]) {
    const receipt = createCorpusRestartReceipt(input);
    const read = readCorpusRestartReceipt(JSON.stringify(receipt));
    assert.equal(read.ok, true); if (read.ok) assert.deepEqual(read.value, receipt);
  }
  const receipt = createCorpusRestartReceipt(waiting);
  assert.equal(receipt.exitCode, 3);
  for (const edit of [{ exitCode: 0 }, { exitCode: 1 }, { message: "Corpus server restarted. New sessions use the new build." }, { existingSessionsVerified: true }, { version: 2 }, { failedStage: "census" }]) {
    assert.equal(readCorpusRestartReceipt(JSON.stringify({ ...receipt, ...edit })).ok, false, JSON.stringify(edit));
  }
  for (const bytes of [undefined, "", "{", "null", "[]", "{}"]) assert.equal(readCorpusRestartReceipt(bytes).ok, false, String(bytes));
});

void test("R8 a ready replacement must be a new, live, family member whose child is not any selected owner's retired child (red: only the owner's own old PID, and any ID, passed)", () => {
  const base = evidence();
  const original = base.selected[0]!;
  const second = { ...original, id: "original-r2", oldGeneration: "old-two", oldPid: 201, replacement: { ...original.replacement!, id: "original-r3", generation: "new-two", pid: 202 } };
  const two = { ...base, selected: [original, second], retired: ["original", "original-r2"], ready: ["original", "original-r2"] };
  assert.equal(corpusRestartExit(two), 0);
  const withReplacement = (index: number, change: Partial<NonNullable<typeof original.replacement>>): CorpusRestartEvidence => ({ ...two,
    selected: two.selected.map((entry, at) => at === index ? { ...entry, replacement: { ...entry.replacement!, ...change } } : entry) });
  for (const [name, input] of [["its own retired child", withReplacement(0, { pid: original.oldPid })], ["another owner's retired child", withReplacement(0, { pid: second.oldPid })],
    ["an unrelated server ID", withReplacement(0, { id: "unrelated" })], ["the same generation", withReplacement(0, { generation: original.oldGeneration })]] as const) {
    assert.equal(corpusRestartExit(input), 1, name);
  }
  assert.equal(corpusRestartExit(withReplacement(0, { id: "original" })), 0); assert.equal(corpusRestartExit(withReplacement(0, { id: "original-r9" })), 0);
});
