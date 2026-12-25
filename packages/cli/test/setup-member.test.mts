import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import type WebSocket from "ws";
import { access, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { test, type TestContext } from "node:test";
import { fleetGatewayCaPath, fleetModeRecordPath } from "@cairn/sidecar/registry-install";
import type { CairnConfigInput } from "@cairn/contract/config";
import { runUninstallCommand } from "../src/uninstall.ts";
import { memberFixture, memberUninstallContext, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { checkSetupMember, checkSetupMemberCorpus, createSetupMemberRuntime, probeSetupMemberAdmission } from "../src/setup-member-runtime.ts";
import { setupAdmissionWaiting } from "../src/member-handoff-guard.ts";
import { setupMemberSteps } from "../src/setup-member.ts";
import { setupAnswersStep } from "../src/setup-answers.ts";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { createSetupGatewaySignIn } from "../src/setup-gateway-sign-in.ts";
import { createSetupHandoffs, HumanStepRequired } from "../src/setup-handoffs.ts";
import { captureToolProcess } from "../src/setup-tool-process.ts";
import { SYSTEM_TOOL_CLOCK } from "../src/herdr-signing/mac-tools.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import type { SetupCheck, SetupContext } from "../src/setup-runner.ts";
import type { SetupMemberRuntime } from "../src/setup-member-runtime.ts";
import { join } from "node:path";
import { withOutsideCommands, withOutsideCommandStep } from "../src/outside-command.ts";
import { SteppedClock } from "./support/setup-clock.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member-node", agents: ["codex"], gatewayKinds: [],
  destination: { hostNodeId: "host", uplinkUrl: memberRequest.uplinkUrl!, reviewResearchHost: "research-node", corpusRepository: "git@github.com:tester/corpus.git", modelGatewayMachine: null } };
const signal = () => new AbortController().signal;
const handoffs = () => createSetupHandoffs({ clock: SYSTEM_TOOL_CLOCK, signal: signal(), print: () => undefined, mode: "answers", isTTY: false });

await test("member order ends with the live corpus read and has no corpus setup steps", options, () => {
  assert.deepEqual(setupMemberSteps({ print: () => undefined, interactive: false, runtime: () => runtimeFixture().runtime }).map(step => step.id),
    ["readiness-openssh", "readiness-docker", "readiness-wsl-holder", "member-install", "gateway-sign-in", "member-corpus-read", "member-legacy-snapshots"]);
});

await test("member check preserves the public home-directory refusal", options, async () => {
  const input = await memberFixture();
  try {
    assert.deepEqual(await checkSetupMember(memberRequest, { ...input.context, environment: {} }, signal()),
      { state: "unknown", reason: "Cannot resolve the home directory. Set HOME to an absolute directory." });
  } finally { await input.close(); }
});

await test("member readback distinguishes absence, authenticated admission and changed identity without writing", options, async () => {
  const input = await memberFixture();
  try {
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "refused");
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId };
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const before = await readFile(input.paths.recordPath, "utf8");
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "done-and-ours");
    assert.equal(await readFile(input.paths.recordPath, "utf8"), before);
    assert.equal((await checkSetupMember({ ...memberRequest, uplinkUrl: "ws://127.0.0.1:9999/connector" }, input.context, signal())).state, "conflicting");
    await writeFile(input.paths.configPath, "{broken");
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "conflicting");
  } finally { await input.close(); }
});

await test("a member check names the service another install rewrote instead of the generic refusal", { ...options, skip: process.platform === "win32" }, async () => {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId };
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const path = join(input.root, "agents", "cairn.connector.plist");
    const text = await readFile(path, "utf8");
    const rewritten = text.replace(`${input.context.repositoryRoot}/packages/connector`, "/opt/other-cairn/packages/connector");
    assert.notEqual(rewritten, text);
    await writeFile(path, rewritten);
    assert.deepEqual(await checkSetupMember(memberRequest, input.context, signal()), { state: "conflicting", reason: `service-modified cairn.connector ${path}` });
  } finally { await input.close(); }
});

await test("missing, empty and malformed credentials never trigger a new member identity", options, async () => {
  for (const contents of [undefined, "", "{}", "not-json"]) {
    const input = await memberFixture();
    try {
      await runMemberInstall(memberRequest, input.context);
      if (contents === undefined) await rm(input.paths.credentialPath); else await writeFile(input.paths.credentialPath, contents);
      const checked = await checkSetupMember(memberRequest, input.context, signal());
      assert.equal(checked.state, "conflicting");
      if (checked.state === "conflicting") assert.equal(checked.reason.includes("not-json"), false);
    } finally { await input.close(); }
  }
});

await test("unavailable admission and unreadable services remain unknown; revocation conflicts", options, async () => {
  const input = await memberFixture();
  try {
    await runMemberInstall(memberRequest, input.context);
    for (const kind of ["unconfirmed", "unavailable", "revoked"] as const) {
      input.control.admission = kind === "unconfirmed" ? { kind, reason: "timeout" } : { kind };
      assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, kind === "revoked" ? "conflicting" : "unknown");
    }
    const manager = { ...input.launchctl.manager, inspect: () => Promise.resolve({ status: "unreadable" as const, name: "member", message: "unavailable" }) };
    assert.equal((await checkSetupMember(memberRequest, { ...input.context, member: { ...input.context.member, manager } }, signal())).state, "unknown");
  } finally { await input.close(); }
});

await test("a member check reports unknown when a claude the connector runs cannot be checked", options, async () => {
  const input = await memberFixture("win32");
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId };
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const installed = input.context.member!.resolveCli!;
    const resolveCli = (command: string) => command === "claude"
      ? Promise.resolve({ found: false as const, command, detail: "PowerShell lookup failed: could not run powershell.exe: Command step deadline reached" }) : installed(command);
    assert.equal((await checkSetupMember(memberRequest, { ...input.context, member: { ...input.context.member, resolveCli } }, signal())).state, "unknown");
  } finally { await input.close(); }
});

function runtimeFixture() {
  let state: SetupCheck = { state: "absent" };
  let installations = 0;
  let admitted = false;
  const context: SetupContext<SetupAnswers> = { answers, environment: {}, platform: "win32", repositoryRoot: "/release" };
  const runtime: SetupMemberRuntime = {
    readCorpus: () => assert.fail("No corpus read expected"), legacySnapshots: () => assert.fail("No cleanup expected"), removeLegacySnapshots: () => assert.fail("No cleanup expected"),
    check: () => Promise.resolve(state), admission: () => Promise.resolve(admitted ? { state: "done-and-ours" } : { state: "absent" }),
    install: () => { installations++; if (admitted) { state = { state: "done-and-ours" }; return Promise.resolve({ status: "written", role: "member", configPath: "/config", nodeId: answers.nodeId }); }
      return Promise.resolve({ status: "refused", admissionKind: "unconfirmed", reason: "admission-unconfirmed: no valid matching sidecar acknowledgment" }); },
  };
  return { context, runtime, count: () => installations, admit: () => { admitted = true; }, state: (next: SetupCheck) => { state = next; } };
}

await test("member corpus check accepts an empty host answer and refuses missing answers and unreachable hosts", options, async () => {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const context = { ...input.context, answers };
    for (const [text, isError, expected] of [["No matches for \".\".", false, { state: "done-and-ours" }],
      ["[host-unreachable] Corpus host host is unreachable", true, { state: "unknown", reason: "host-unreachable: host" }],
      ["[host-corpus-restarting] Reader is restarting", true, { state: "unknown", reason: "host-corpus-restarting: host" }],
      ["", false, { state: "unknown", reason: "Corpus read failed on host host." }]] as const) {
      let reads = 0;
      const runtime = { ...runtimeFixture().runtime, readCorpus: (incoming: AbortSignal) => checkSetupMemberCorpus(context, incoming,
        () => { reads++; return Promise.resolve({ text, isError }); }) };
      const step = setupMemberSteps({ print: () => undefined, interactive: false, runtime: () => runtime }).find(candidate => candidate.id === "member-corpus-read")!;
      assert.deepEqual(await step.check(context, signal()), expected);
      assert.equal(reads, 1);
    }
    assert.deepEqual(await checkSetupMemberCorpus(context, signal(), () => Promise.reject(new Error("no answer"))),
      { state: "unknown", reason: "host-unreachable: host" });
  } finally { await input.close(); }
});

await test("member MCP logs failures safely and closes its read on the step deadline", options, async () => {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const context = { ...input.context, answers };
    for (const outcome of ["success", "failure", "deadline"] as const) {
      const deadline = new AbortController(); const clock = new SteppedClock(); let elapsed = 0; let closed = false;
      const ready = Promise.withResolvers<void>(); const path = join(input.root, `${outcome}.jsonl`);
      const pending = withOutsideCommands(context, () => withOutsideCommandStep({ signal: deadline.signal, milliseconds: 60_000, clock, now: () => elapsed },
        () => checkSetupMemberCorpus(context, signal(), async (_invocation, _cwd, incoming) => {
          try {
            ready.resolve();
            if (outcome === "deadline") await new Promise<void>((_resolve, reject) => incoming.addEventListener("abort", () => reject(new Error("Step deadline", { cause: incoming.reason })), { once: true }));
            if (outcome === "failure") throw Object.assign(new Error("Bearer synthetic-member-secret"), { code: "ECONNREFUSED" });
            return { text: "private corpus answer", isError: false };
          } finally { closed = true; }
        })), { path });
      await ready.promise; if (outcome === "deadline") { elapsed = 60_000; deadline.abort(new Error("Step deadline")); }
      const result = await pending; const text = await readFile(path, "utf8"); const row = JSON.parse(text.trim()) as Record<string, unknown>;
      assert.equal(closed, true); assert.equal(row.elapsedMs, elapsed); assert.deepEqual(row.limit, { kind: "step", milliseconds: 60_000 });
      assert.doesNotMatch(text + JSON.stringify(result), /private corpus answer|synthetic-member-secret/);
      if (outcome === "success") assert.deepEqual(result, { state: "done-and-ours" });
      else { assert.equal(result.state, "unknown"); assert.ok("reason" in result); assert.match(result.reason, /host-unreachable: host.*Log: /); assert.ok(result.reason.includes(path));
        assert.match(String(row.stderrTail), /Member MCP session (?:failed|cancelled)/); if (outcome === "failure") assert.equal(row.errorCode, "ECONNREFUSED"); }
    }
  } finally { await input.close(); }
});

await test("the real installer's denied outcome reaches the host admission handoff", options, async () => {
  const input = await memberFixture();
  try {
    let installations = 0;
    const runtime: SetupMemberRuntime = {
      readCorpus: () => assert.fail("No corpus read expected"), legacySnapshots: () => assert.fail("No cleanup expected"), removeLegacySnapshots: () => assert.fail("No cleanup expected"),
      withAdmissionWait: createSetupMemberRuntime({ ...input.context, answers }, true).withAdmissionWait!,
      check: (request, incoming) => checkSetupMember(request, input.context, incoming),
      admission: (request, incoming) => checkSetupMember(request, input.context, incoming, true),
      install: (request) => { installations++; return runMemberInstall(request, input.context); },
    };
    const install = setupMemberSteps({ print: () => undefined, interactive: false, runtime: () => runtime }).find(step => step.id === "member-install")!;
    await assert.rejects(install.action({ ...input.context, answers }, handoffs(), signal()), (error: unknown) => error instanceof HumanStepRequired && error.message === "Approve this machine in the web app, then rerun cairn setup.");
    assert.equal(input.output.some(line => line.startsWith("cairn admit ")), false);
    const fallback = setupMemberSteps({ print: () => undefined, interactive: false, printAdmitLine: true, runtime: () => runtime }).find(step => step.id === "member-install")!;
    await assert.rejects(fallback.action({ ...input.context, answers }, handoffs(), signal()), HumanStepRequired);
    assert.ok(input.output.some(line => line.startsWith("cairn admit ")));
    assert.equal(installations, 2);
    await fallback.action({ ...input.context, answers }, { ...handoffs(), human: async (_line, check) => {
      assert.equal(await setupAdmissionWaiting(input.context.environment), true);
      assert.equal((await check()).state, "absent");
      input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host", modelGateway: { mode: "own-logins" } };
      assert.equal((await check()).state, "done-and-ours");
    } }, signal());
    assert.equal(await setupAdmissionWaiting(input.context.environment), false);
    assert.equal(installations, 4);
    assert.equal((await install.check({ ...input.context, answers }, signal())).state, "done-and-ours");
  } finally { await input.close(); }
});

await test("guided member setup writes the host's review data host, or omits the section and says so once", options, async () => {
  const rerun = `Review history not set up; rerun cairn setup --join ${new URL(memberRequest.uplinkUrl!).host} to add it.`;
  const rows: ReadonlyArray<Readonly<{ name: string; reviewDataHost?: string; installed?: string; adopted?: true; written?: string; notice: boolean }>> = [
    { name: "host with a data host", reviewDataHost: "review-host", written: "review-host", notice: false },
    { name: "host without a data host", notice: true },
    { name: "host names this member as its data host", reviewDataHost: answers.nodeId, notice: false },
    { name: "member config already has review history", installed: "review-host", written: "review-host", notice: false },
    { name: "adopted connector on a host with a data host", reviewDataHost: "review-host", installed: "none", adopted: true, notice: true },
  ];
  for (const row of rows) {
    const input = await memberFixture();
    try {
      input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
      const joined: SetupAnswers = { ...answers, destination: { ...answers.destination, ...(row.reviewDataHost === undefined ? {} : { reviewDataHost: row.reviewDataHost }) } };
      const context = { ...input.context, answers: joined };
      const runtime: SetupMemberRuntime = { ...runtimeFixture().runtime,
        check: (request, incoming) => checkSetupMember(request, input.context, incoming),
        install: request => runMemberInstall(request, input.context) };
      const printed: string[] = [];
      const install = setupMemberSteps({ print: line => printed.push(line), interactive: false, ...(row.adopted ? { adopted: true } : {}), runtime: () => runtime })
        .find(step => step.id === "member-install")!;
      if (row.installed === undefined) {
        assert.equal((await install.check(context, signal())).state, "absent", row.name);
        await install.action(context, handoffs(), signal());
      } else {
        const request = row.installed === "none" ? memberRequest : { ...memberRequest, reviewDataHost: row.installed };
        assert.equal((await runMemberInstall(request, input.context)).status, "written", row.name);
        assert.equal((await install.check(context, signal())).state, "done-and-ours", row.name);
      }
      assert.equal((await install.check(context, signal())).state, "done-and-ours", row.name);
      const config = JSON.parse(await readFile(input.paths.configPath, "utf8")) as CairnConfigInput;
      assert.deepEqual(config.reviewHistory, row.written === undefined ? undefined : { dataHostNodeId: row.written }, row.name);
      const notice = row.reviewDataHost === undefined ? "Review history not set up." : rerun;
      assert.deepEqual(printed.filter(line => line.startsWith("Review history")), row.notice ? [notice] : [], row.name);
    } finally { await input.close(); }
  }
});

async function guidedScheduledReviewRun(scheduledReviewRepository: string | undefined, installedRepository?: string, adopted?: true) {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
    const context = { ...input.context, answers: { ...answers, ...(scheduledReviewRepository === undefined ? {} : { scheduledReviewRepository }) } };
    const runtime: SetupMemberRuntime = { ...runtimeFixture().runtime,
      check: (request, incoming) => checkSetupMember(request, input.context, incoming),
      install: request => runMemberInstall(request, input.context) };
    const printed: string[] = [];
    const install = setupMemberSteps({ print: line => printed.push(line), interactive: false, ...(adopted ? { adopted } : {}), runtime: () => runtime }).find(step => step.id === "member-install")!;
    if (installedRepository === undefined) {
      assert.equal((await install.check(context, signal())).state, "absent");
      await install.action(context, handoffs(), signal());
    } else assert.equal((await runMemberInstall({ ...memberRequest, ...(installedRepository === "" ? {} : { scheduledReviewRepository: installedRepository }) }, input.context)).status, "written");
    assert.equal((await install.check(context, signal())).state, "done-and-ours");
    assert.equal((await install.check(context, signal())).state, "done-and-ours");
    const config = JSON.parse(await readFile(input.paths.configPath, "utf8")) as CairnConfigInput;
    return { written: config.connector?.scheduledReviewRepository, notices: printed.filter(line => line.startsWith("Scheduled reviews")) };
  } finally { await input.close(); }
}

await test("guided member setup with a repository answer writes the scheduled review repository", options, async () => {
  assert.deepEqual(await guidedScheduledReviewRun("Tester/Review-Runtime"), { written: "tester/review-runtime", notices: [] });
});

await test("guided member setup without a repository answer leaves it unset and says so once", options, async () => {
  assert.deepEqual(await guidedScheduledReviewRun(undefined), { written: undefined, notices: ["Scheduled reviews not set up."] });
  // A repository set earlier by hand must not read as unset.
  assert.deepEqual(await guidedScheduledReviewRun(undefined, "tester/review-runtime"), { written: "tester/review-runtime", notices: [] });
});

await test("an adopted connector with a repository answer and no installed repository says scheduled reviews are not set up once", options, async () => {
  assert.deepEqual(await guidedScheduledReviewRun("tester/review-runtime", "", true), { written: undefined, notices: ["Scheduled reviews not set up; rerun cairn setup to add it."] });
});

await test("saved answers refuse a scheduled review repository that differs from the installed one before writing", options, async () => {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
    assert.equal((await runMemberInstall({ ...memberRequest, scheduledReviewRepository: "Tester/Review-Runtime" }, input.context)).status, "written");
    const destination = { ...answers.destination };
    delete destination.corpusRepository;
    const context = (scheduledReviewRepository?: string) => ({ ...input.context,
      answers: { ...answers, destination, ...(scheduledReviewRepository === undefined ? {} : { scheduledReviewRepository }) } });
    const changed = context("tester/other-runtime");
    const refusal = await setupAnswersStep(changed.answers, undefined).check(changed, signal());
    assert.equal(refusal.state, "conflicting");
    assert.ok("reason" in refusal && refusal.reason.startsWith("Scheduled review repository cannot change after installation."));
    await assert.rejects(setupAnswersStep(changed.answers, undefined).action(changed, handoffs(), signal()), { message: "Scheduled review repository cannot change after installation." });
    await assert.rejects(stat(resolveSetupAnswersPath(input.context.environment)), { code: "ENOENT" });
    for (const kept of [context("tester/review-runtime"), context()]) assert.equal((await setupAnswersStep(kept.answers, undefined).check(kept, signal())).state, "absent");
  } finally { await input.close(); }
});

await test("an adopted connector keeps an unset or hand-set repository and names the rerun only when unset", options, async () => {
  assert.deepEqual(await guidedScheduledReviewRun(undefined, "", true), { written: undefined, notices: ["Scheduled reviews not set up; rerun cairn setup to add it."] });
  assert.deepEqual(await guidedScheduledReviewRun(undefined, "tester/review-runtime", true), { written: "tester/review-runtime", notices: [] });
});

await test("saved answers accept an installed scheduled review repository that matches the answer in another case", options, async () => {
  const input = await memberFixture();
  try {
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host" };
    assert.equal((await runMemberInstall({ ...memberRequest, scheduledReviewRepository: "tester/review-runtime" }, input.context)).status, "written");
    const destination = { ...answers.destination };
    delete destination.corpusRepository;
    const mixed = { ...input.context, answers: { ...answers, destination, scheduledReviewRepository: "Tester/Review-Runtime" } };
    assert.equal((await setupAnswersStep(mixed.answers, undefined).check(mixed, signal())).state, "absent");
  } finally { await input.close(); }
});

await test("the applied gateway route, fleet record, CA and corpus node must match the authenticated host", options, async () => {
  const input = await memberFixture();
  try {
    await runMemberInstall(memberRequest, input.context);
    const ca = await readFile(new URL("../../connector/test/fixtures/gateway-ca.pem", import.meta.url), "utf8");
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId, canonicalCorpusNodeId: "host",
      modelGateway: { mode: "gateway", gatewayNodeId: "host", relayUrl: "wss://relay.example.test", claudeCa: ca } };
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    assert.equal((await runMemberInstall(memberRequest, input.context)).status, "written");
    const configText = await readFile(input.paths.configPath, "utf8");
    const config = JSON.parse(configText) as CairnConfigInput;
    assert.ok(config.connector?.paths?.stateRoot);
    assert.equal(config.corpus?.canonicalNodeId, "host");
    assert.equal(config.connector.modelGateway?.mode, "client");
    const modePath = fleetModeRecordPath(config.connector.paths.stateRoot);
    const caPath = fleetGatewayCaPath(input.paths.cairnState);
    const modeText = await readFile(modePath, "utf8");
    const caText = await readFile(caPath, "utf8");
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "done-and-ours");
    for (const text of [JSON.stringify({ mode: "pending" }), JSON.stringify({ mode: "own-logins" })]) {
      await writeFile(modePath, text);
      assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    }
    await writeFile(modePath, "broken");
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "unknown");
    await writeFile(modePath, modeText);
    for (const text of ["", caText.replace("cairn-gateway-node: host", "cairn-gateway-node: other")]) {
      await writeFile(caPath, text);
      assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    }
    await rm(caPath);
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    await writeFile(caPath, caText);
    for (const change of [(value: CairnConfigInput) => { delete value.connector!.modelGateway; }, (value: CairnConfigInput) => { delete value.corpus!.canonicalNodeId; }]) {
      const changed = structuredClone(config); change(changed);
      await writeFile(input.paths.configPath, JSON.stringify(changed));
      assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "absent");
    }
    await writeFile(input.paths.configPath, configText);
    assert.equal((await checkSetupMember(memberRequest, input.context, signal())).state, "done-and-ours");
  } finally { await input.close(); }
});

await test("member setup moves off a held saved gateway port to a free override", { ...options, skip: process.platform === "win32" }, async context => {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  const held = createServer();
  const reserved = createServer();
  context.after(() => new Promise<void>(resolve => held.close(() => resolve())));
  held.listen(0, "127.0.0.1");
  reserved.listen(0, "127.0.0.1");
  await Promise.all([once(held, "listening"), once(reserved, "listening")]);
  const oldAddress = held.address(), newAddress = reserved.address();
  assert.ok(oldAddress !== null && typeof oldAddress !== "string" && newAddress !== null && typeof newAddress !== "string");
  await new Promise<void>((resolve, reject) => reserved.close(error => error === undefined ? resolve() : reject(error)));
  const modelGateway = { mode: "gateway" as const, gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex" as const] };
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway };
  assert.equal((await runMemberInstall({ ...memberRequest, gatewayClientPorts: { codex: oldAddress.port } }, input.context)).status, "written");
  const setupContext = { ...input.context, member: { ...input.context.member, guidedSetup: true,
    qualifyGateway: () => Promise.resolve({ nodeId: answers.nodeId, modelGateway }) } };
  const request = { ...memberRequest, gatewayClientExpected: true, gatewayClientPorts: { codex: newAddress.port } };
  const outcome = await runMemberInstall(request, setupContext);
  assert.equal(outcome.status, "written", JSON.stringify(outcome));
  const config = JSON.parse(await readFile(input.paths.configPath, "utf8")) as CairnConfigInput;
  assert.equal(config.connector?.modelGateway?.codex?.port, newAddress.port);
  assert.equal((await checkSetupMember(request, setupContext, signal())).state, "done-and-ours");
});

await test("a member install keeps Codex's gateway block while Codex has a gateway, and uninstall removes it", { ...options, skip: process.platform === "win32" }, async context => {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  const ingress = createHttpServer((_request, response) => { response.writeHead(403).end(); });
  const reserved = createServer();
  ingress.listen(0, "127.0.0.1");
  reserved.listen(0, "127.0.0.1");
  await Promise.all([once(ingress, "listening"), once(reserved, "listening")]);
  context.after(() => new Promise<void>(resolve => ingress.close(() => resolve())));
  const clientPort = (reserved.address() as { port: number }).port;
  const port = (ingress.address() as { port: number }).port;
  await new Promise<void>(resolve => reserved.close(() => resolve()));
  const modelGateway = { mode: "gateway" as const, gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex" as const] };
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway };
  // This case reads the real port file and ingress, so the fixture's stand-in answer goes.
  input.context = { ...input.context, member: { ...input.context.member, codexPort: undefined } };
  const request = { ...memberRequest, gatewayClientPorts: { codex: clientPort } };
  const home = input.context.environment.HOME!;
  const config = join(home, ".codex", "config.toml");
  const recorded = async () => (JSON.parse(await readFile(input.paths.recordPath, "utf8")) as { codexDefaultConfig?: string }).codexDefaultConfig;
  const install = async () => { const outcome = await runMemberInstall(request, input.context); assert.equal(outcome.status, "written", JSON.stringify(outcome)); };
  // A first install: no launcher exists yet, so the block runs the installing release's own CLI.
  const stateRoot = join(input.paths.cairnState, "connector");
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await writeFile(join(stateRoot, "codex-ingress-port"), `${String(port)}\n`);
  await install();
  await assert.rejects(access(join(home, ".local", "bin", "cairn.mjs")), "no launcher was published");
  const entry = join(input.context.repositoryRoot, "packages", "cli", "dist", "bin.js");
  assert.ok((await readFile(config, "utf8")).includes(JSON.stringify([entry, "codex-gateway-check", String(port)])));
  assert.ok((await readFile(config, "utf8")).includes(`base_url='http://127.0.0.1:${String(port)}/backend-api/codex'`));
  assert.equal(await recorded(), config);
  assert.equal((await checkSetupMember(request, input.context, signal())).state, "done-and-ours");
  const current = await readFile(config, "utf8");
  await writeFile(config, current.replace(JSON.stringify(entry), JSON.stringify("/releases/older/packages/cli/dist/bin.js")));
  assert.equal((await checkSetupMember(request, input.context, signal())).state, "absent", "another release is stale");
  await writeFile(config, "model = 'mine'\n");
  assert.equal((await checkSetupMember(request, input.context, signal())).state, "absent");
  await install();
  // A config that became a link after the install: Codex still follows it to the block.
  await rename(config, `${config}.real`);
  await symlink(`${config}.real`, config);
  assert.deepEqual(await checkSetupMember(request, input.context, signal()),
    { state: "conflicting", reason: `Codex uses Cairn's block in ${config}, but it is not a regular file.` });
  await rm(config);
  await rename(`${config}.real`, config);
  const elsewhere = { ...input.context, environment: { ...input.context.environment, CODEX_HOME: join(home, "other") } };
  assert.equal((await runMemberInstall(request, elsewhere)).status, "written");
  assert.ok(input.output.includes(`Codex gateway default: using ${config}, not CODEX_HOME.`), input.output.join("\n"));
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway: { mode: "own-logins" } };
  assert.equal((await checkSetupMember(request, { ...input.context, member: { ...input.context.member, guidedSetup: true,
    qualifyGateway: () => Promise.resolve({ nodeId: answers.nodeId, modelGateway: { mode: "own-logins" } }) } }, signal())).state, "absent");
  await install();
  assert.equal(await readFile(config, "utf8"), "model = 'mine'\n");
  assert.equal(await recorded(), undefined);
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway };
  await install();
  await runUninstallCommand(["--yes"], memberUninstallContext(input));
  assert.equal(await readFile(config, "utf8"), "model = 'mine'\n");
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

// A host that cannot read its install record admits the member and sends no gateway choice.
async function memberBesideSilentHost(context: TestContext, installedPort?: number) {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  const modelGateway = { mode: "gateway" as const, gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex" as const] };
  const silent = { kind: "admitted" as const, nodeId: answers.nodeId };
  input.control.admission = installedPort === undefined ? silent : { ...silent, modelGateway };
  const installed = installedPort === undefined ? memberRequest : { ...memberRequest, gatewayClientPorts: { codex: installedPort } };
  assert.equal((await runMemberInstall(installed, input.context)).status, "written");
  input.control.admission = silent;
  const guided = { ...input.context,
    member: { ...input.context.member, guidedSetup: true, qualifyGateway: () => Promise.resolve({ nodeId: answers.nodeId }) } };
  return { input, guided };
}

await test("member setup applies a new gateway port when the host names no gateway", { ...options, skip: process.platform === "win32" }, async context => {
  const [installedPort, askedPort] = [await freePort(), await freePort()];
  const { input, guided } = await memberBesideSilentHost(context, installedPort);
  const request = { ...memberRequest, gatewayClientExpected: true, gatewayClientPorts: { codex: askedPort } };
  assert.deepEqual(await checkSetupMember(request, guided, signal()), { state: "absent" });
  const outcome = await runMemberInstall(request, guided);
  assert.equal(outcome.status, "written", JSON.stringify(outcome));
  const config = JSON.parse(await readFile(input.paths.configPath, "utf8")) as CairnConfigInput;
  assert.equal(config.connector?.modelGateway?.codex?.port, askedPort);
  assert.deepEqual(await checkSetupMember(request, guided, signal()), { state: "done-and-ours" });
});

await test("member setup stays done with the saved gateway port when the host names no gateway", { ...options, skip: process.platform === "win32" }, async context => {
  const installedPort = await freePort();
  const { guided } = await memberBesideSilentHost(context, installedPort);
  assert.deepEqual(await checkSetupMember(memberRequest, guided, signal()), { state: "done-and-ours" });
  assert.deepEqual(await checkSetupMember({ ...memberRequest, gatewayClientPorts: { codex: installedPort } }, guided, signal()), { state: "done-and-ours" });
});

await test("member setup refuses a gateway port it has no route for when the host names no gateway", { ...options, skip: process.platform === "win32" }, async context => {
  const { guided } = await memberBesideSilentHost(context);
  assert.deepEqual(await checkSetupMember({ ...memberRequest, gatewayClientPorts: { codex: 23_456 } }, guided, signal()),
    { state: "conflicting", reason: "Gateway port 23456 not applied: the host names no gateway. Run cairn setup on the host, then rerun here." });
});

await test("a member install leaves a person's own choice and a linked config alone, waits for no port, and counts them done",
  { ...options, skip: process.platform === "win32" }, async context => {
    const input = await memberFixture("darwin");
    context.after(() => input.close());
    // No connector answers, so a pass that waited for the port would refuse.
    input.context = { ...input.context, member: { ...input.context.member, codexPort: () => Promise.resolve(undefined) } };
    input.control.admission = { kind: "admitted", nodeId: answers.nodeId,
      modelGateway: { mode: "gateway", gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex"] } };
    const request = { ...memberRequest, gatewayClientPorts: { codex: await freePort() } };
    const folder = join(input.context.environment.HOME!, ".codex");
    const config = join(folder, "config.toml");
    await mkdir(folder, { recursive: true });
    const leftAlone = async (content: string, reason: string) => {
      const outcome = await runMemberInstall(request, input.context);
      assert.equal(outcome.status, "written", JSON.stringify(outcome));
      assert.equal(await readFile(config, "utf8"), content);
      assert.ok(input.output.includes(`Codex gateway default not changed: ${config}, ${reason}.`), input.output.join("\n"));
      assert.equal((await checkSetupMember(request, input.context, signal())).state, "done-and-ours");
    };
    await writeFile(config, "model_provider = \"openai\"\n");
    await leftAlone("model_provider = \"openai\"\n", "it already sets model_provider");
    await writeFile(join(folder, "mine.toml"), "model = 'mine'\n");
    await rm(config);
    await symlink(join(folder, "mine.toml"), config);
    await leftAlone("model = 'mine'\n", "it is not a regular file");
  });

await test("member setup accepts its own macOS connector holding the planned port", { ...options, skip: process.platform !== "darwin" }, async context => {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  const control = createServer();
  context.after(() => new Promise<void>(resolve => control.close(() => resolve())));
  const boundPort = new Promise<number>((resolve, reject) => {
    control.once("connection", socket => {
      socket.setEncoding("utf8");
      let payload = "";
      socket.on("data", (chunk: string) => { payload += chunk; });
      socket.once("end", () => resolve(Number(payload)));
      socket.once("error", reject);
    });
  });
  control.listen(0, "127.0.0.1");
  await once(control, "listening");
  const address = control.address();
  assert.ok(address !== null && typeof address !== "string");
  const listenerStop = new AbortController();
  const listener = captureToolProcess({ platform: "darwin", architecture: process.arch, environment: process.env, signal: listenerStop.signal },
    process.execPath, ["--input-type=module", "--eval", `
      import { createConnection, createServer } from "node:net";
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const port = server.address().port;
        const channel = createConnection({ host: "127.0.0.1", port: ${address.port} });
        channel.once("connect", () => channel.end(String(port)));
      });
    `], process.env, { detached: false, killGraceMs: 0, timeoutMs: options.timeout }).catch((error: unknown) => {
    if (!listenerStop.signal.aborted) throw error;
  });
  context.after(async () => {
    listenerStop.abort();
    await listener;
  });
  const port = await Promise.race([boundPort, listener.then(() => { throw new Error("Gateway listener exited before binding"); })]);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535);
  const modelGateway = { mode: "gateway" as const, gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex" as const] };
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway };
  const request = { ...memberRequest, gatewayClientExpected: true, gatewayClientPorts: { codex: port } };
  assert.equal((await runMemberInstall(request, input.context)).status, "written");
  const manager = {
    ...input.launchctl.manager,
    async inspect(target: Parameters<typeof input.launchctl.manager.inspect>[0]) {
      const reading = await input.launchctl.manager.inspect(target);
      return target.kind === "launchd" && target.label.endsWith(".connector") && reading.status === "present"
        ? { ...reading, pid: process.pid } : reading;
    },
  };
  const guided = { ...input.context, member: { ...input.context.member, manager, guidedSetup: true } };
  const outcome = await runMemberInstall(request, guided);
  assert.equal(outcome.status, "written", JSON.stringify(outcome));
  assert.equal((await checkSetupMember(request, guided, signal())).state, "done-and-ours");
});

await test("member setup keeps a working gateway enabled when Herdr replacement is refused", { ...options, skip: process.platform === "win32" }, async context => {
  const input = await memberFixture("darwin");
  context.after(() => input.close());
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const modelGateway = { mode: "gateway" as const, gatewayNodeId: "host", relayUrl: "wss://relay.example.test", balancers: ["codex" as const] };
  input.control.admission = { kind: "admitted", nodeId: answers.nodeId, modelGateway };
  const request = { ...memberRequest, gatewayClientExpected: true, gatewayClientPorts: { codex: address.port } };
  assert.equal((await runMemberInstall(request, input.context)).status, "written");
  const before = await readFile(input.paths.configPath, "utf8");
  const config = JSON.parse(before) as CairnConfigInput;
  assert.ok(config.connector?.paths);
  const mode = fleetModeRecordPath(config.connector.paths.stateRoot);
  const savedMode = await readFile(mode, "utf8");
  const guided = { ...input.context,
    member: { ...input.context.member, guidedSetup: true, qualifyGateway: () => Promise.resolve({ nodeId: answers.nodeId, modelGateway }) },
  };
  // Test contract corrected because: a session change needs --restart-herdr first; the flagged path keeps the session guard (CAI-5864).
  const unflagged = await runMemberInstall({ ...request, overwrite: true, session: "other-session" }, guided);
  assert.equal(unflagged.status === "refused" ? unflagged.reasonCode?.cause : undefined, "definition-changed");
  assert.equal(await readFile(input.paths.configPath, "utf8"), before);
  assert.equal(await readFile(mode, "utf8"), savedMode);
  const outcome = await runMemberInstall({ ...request, overwrite: true, session: "other-session", restartHerdr: true }, guided);
  assert.equal(outcome.status, "refused", JSON.stringify(outcome));
  assert.match(outcome.status === "refused" ? outcome.reason : "", /Herdr session or config home would change/u);
  assert.equal(await readFile(input.paths.configPath, "utf8"), before);
  assert.equal(await readFile(mode, "utf8"), savedMode);
});

await test("unknown and conflicting checks prohibit installing and unrelated failures never become admission waits", options, async () => {
  const inner = new AbortController(); const clock = new SteppedAdmissionClock(); let terminated = false;
  const result = await probeSetupMemberAdmission({ url: memberRequest.uplinkUrl!, nodeId: answers.nodeId, secret: "synthetic-member", forkCommit: "commit", daemonProtocolVersion: 29, signal: inner.signal, clock, ceilingMilliseconds: 60_000,
    socket: () => { const peer = Object.assign(new EventEmitter(), { terminate: () => { terminated = true; } });
      queueMicrotask(() => { inner.abort(); peer.emit("unexpected-response", {}, { statusCode: 503, headers: {}, resume() {} }); }); return peer as unknown as WebSocket; },
  }, signal());
  assert.deepEqual(result, { kind: "unconfirmed", reason: "cancelled" }); assert.equal(terminated, true); assert.equal(clock.pendingTimers(), 0);
  for (const state of ["unknown", "conflicting"] as const) {
    const input = runtimeFixture(); input.state({ state, reason: "Stop" });
    const install = setupMemberSteps({ print: () => undefined, interactive: false, runtime: () => input.runtime }).find(step => step.id === "member-install")!;
    await assert.rejects(install.action(input.context, handoffs(), signal()));
    assert.equal(input.count(), 0);
  }
  const adopted = runtimeFixture(); adopted.admit();
  const adoptedInstall = setupMemberSteps({ print: () => undefined, interactive: false, adopted: true, runtime: () => adopted.runtime }).find(step => step.id === "member-install")!;
  await assert.rejects(adoptedInstall.action(adopted.context, handoffs(), signal()), /Adopted connector is not ready\./u);
  assert.equal(adopted.count(), 0);
  const input = runtimeFixture(); input.runtime.install = () => Promise.resolve({ status: "refused", reason: "host-endpoint-unusable" });
  const install = setupMemberSteps({ print: () => undefined, interactive: false, runtime: () => input.runtime }).find(step => step.id === "member-install")!;
  await assert.rejects(install.action(input.context, { ...handoffs(), human: () => assert.fail("must not wait") }, signal()), /host-endpoint-unusable/u);
  for (const admissionKind of ["denied", "unconfirmed", "unavailable"] as const) {
    input.runtime.install = () => Promise.resolve({ status: "refused", admissionKind, reason: "Pending approval" });
    await assert.rejects(install.action(input.context, handoffs(), signal()), (error: unknown) => error instanceof HumanStepRequired && error.message === "Approve this machine in the web app, then rerun cairn setup.");
  }
  input.runtime.install = () => Promise.resolve({ status: "refused", admissionKind: "join-stopped", reason: "Join refused" });
  await assert.rejects(install.action(input.context, handoffs(), signal()), (error: unknown) => error instanceof HumanStepRequired && error.message === "Rerun cairn setup --print-admit-line.");
  for (const outcome of [{ status: "refused" as const, reason: "admission-unconfirmed: unrelated failure" },
    { status: "refused" as const, admissionKind: "revoked" as const, reason: "admission-unconfirmed: revoked" }]) {
    input.runtime.install = () => Promise.resolve(outcome);
    await assert.rejects(install.action(input.context, { ...handoffs(), human: () => assert.fail("must not wait") }, signal()), /admission-unconfirmed/u);
  }
});

await test("deferred member setup names the installer when the browser join stops", options, async () => {
  const input = runtimeFixture();
  input.runtime.install = () => Promise.resolve({ status: "refused", admissionKind: "join-stopped", reason: "Join refused" });
  const install = setupMemberSteps({ print: () => undefined, interactive: false, bootstrap: true, runtime: () => input.runtime }).find(step => step.id === "member-install")!;
  await assert.rejects(install.action({ ...input.context, platform: "darwin" }, handoffs(), signal()),
    /Rerun install\.sh with --print-admit-line\.$/u);
});

await test("member approval timeout tells the operator which command to rerun", options, async () => {
  const input = runtimeFixture();
  input.runtime.install = () => Promise.resolve({ status: "refused", admissionKind: "approval-pending", reason: "Pending approval" });
  for (const [bootstrap, platform, command] of [[false, "win32", "setup"], [true, "win32", "install.ps1"], [true, "darwin", "install.sh"]] as const) {
    const install = setupMemberSteps({ print: () => undefined, interactive: false, bootstrap, runtime: () => input.runtime }).find(step => step.id === "member-install")!;
    await assert.rejects(install.action({ ...input.context, platform }, handoffs(), signal()), {
      message: `Approval timed out. Rerun ${command} and approve the new request.`,
    });
  }
});

await test("member setup prints coded Herdr resume issues", options, async () => {
  const input = runtimeFixture();
  const lines: string[] = [];
  input.runtime.install = () => Promise.resolve({ status: "written", configPath: "config.json", role: "member", nodeId: answers.nodeId,
    herdrResume: [{ status: "unconfirmed", paneId: "w1:p1", name: "worker", reason: "Restored shell unconfirmed" }] });
  const install = setupMemberSteps({ print: line => lines.push(line), interactive: false, restartHerdr: true,
    runtime: () => input.runtime }).find(step => step.id === "member-install")!;
  const herdrResume: NonNullable<typeof input.context.herdrResume> = [];
  await install.action({ ...input.context, herdrResume }, handoffs(), signal());
  assert.deepEqual(lines, ["herdr-resume-unconfirmed (w1:p1): worker: Restored shell unconfirmed"]);
  assert.deepEqual(herdrResume.map(issue => issue.paneId), ["w1:p1"]);
  // Test contract corrected because: the step now also waits for the upgrade lock and for agents to come back.
  assert.equal(install.actionCeilingMs?.(input.context), 1_380_000);
});

await test("gateway sign-in refusal names the command that accepts restart consent", options, async () => {
  const input = runtimeFixture();
  for (const [bootstrap, command] of [[false, "cairn setup"], [true, "install.ps1"]] as const) {
    const config = { bootstrap, print: () => undefined, interactive: true, applies: () => true,
      check: () => Promise.resolve({ state: "absent" } as const),
      install: () => Promise.resolve({ status: "refused", reason: "Herdr would restart.",
        reasonCode: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" } } as const),
    };
    const gateway = createSetupGatewaySignIn<SetupAnswers>(config);
    await assert.rejects(gateway.step.action(input.context, handoffs(), signal()), {
      message: `herdr-change-needs-herdr-track (definition-changed): Herdr would restart. Rerun ${command} with --restart-herdr.`,
    });
  }
});

await test("gateway sign-in requires the install completion line, restores the terminal and never treats Enter as proof", options, async () => {
  for (const completion of ["", "Gateway sign-in complete.", "Gateway sign-in complete. extra"]) {
    const events: string[] = [];
    const input = runtimeFixture(); input.admit();
    const gateway = createSetupGatewaySignIn<SetupAnswers>({ print: () => undefined, interactive: true, applies: () => true,
      suspendQuestions: () => { events.push("suspend"); return () => { events.push("restore"); }; },
      check: () => Promise.resolve({ state: "done-and-ours" }),
      install: async (_context, _signal, print) => { print(completion); events.push("install"); return input.runtime.install(memberRequest, signal(), print); },
    });
    assert.equal((await gateway.step.check(input.context, signal())).state, "absent");
    const pending = gateway.step.action(input.context, handoffs(), signal());
    if (completion === "Gateway sign-in complete.") await pending; else await assert.rejects(pending);
    assert.equal((await gateway.step.check(input.context, signal())).state, completion === "Gateway sign-in complete." ? "done-and-ours" : "absent");
    assert.deepEqual(events, ["suspend", "install", "restore"]);
  }
});
