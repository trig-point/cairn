#!/usr/bin/env node
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveMember, hostJoinAddress, memberAdmissionConfirmed, memberAnswers, memberJoinDestination, memberSetupOutcome, openMemberAdmitLine, requireHostRevoke, requireJoinName, retryMemberSetup, sealMemberAdmitLine } from "../support/install-member.mts";

const destination = { hostNodeId: "windows-host", browserOrigin: "https://web.example.test", uplinkUrl: "wss://uplink.example.test/connector",
  reviewResearchHost: "windows-host", modelGatewayMachine: null };

void test("member answers carry the join destination unchanged and refuse a host or empty identity", () => {
  assert.deepEqual(memberAnswers(destination, ["codex"], "mac-member"), { version: 1, role: "member", nodeId: "mac-member", agents: ["codex"], gatewayKinds: [], destination });
  for (const node of ["", "windows-host", "bad node"]) assert.throws(() => memberAnswers(destination, ["codex"], node), /identity/u, node);
  assert.throws(() => memberAnswers(destination, [], "mac-member"), /identity/u);
});

void test("the host's last join line yields the uplink address the member fetches its destination from", async () => {
  const line = (host: string) => `On each member, run the install script with --join ${host}`;
  const address = hostJoinAddress(`Setup answers checked.\r\n${line("web.example.test")}\r\n[setup] ${line("uplink.example.test")}\r\n`);
  assert.equal(address, "uplink.example.test");
  for (const output of ["", "Setup answers checked.", line(""), line("uplink_example"), line("uplink.example.test extra"), line("https://uplink.example.test")]) {
    assert.throws(() => hostJoinAddress(output), /did not print a join address/u, output);
  }
  const requested: string[] = [];
  const served = await memberJoinDestination(address, url => { requested.push(url); return Promise.resolve(new Response(JSON.stringify({ version: 1, destination }))); });
  assert.deepEqual([served, requested], [destination, ["https://uplink.example.test/.well-known/cairn-join"]]);
});

void test("member setup is admitted only on exit 0 with the admitted line, and waits only on the approval stop", () => {
  const admitted = "admitted: the sidecar acknowledged this member; feed and spawn readiness are separate checks";
  const pending = "member-install: Approve this machine in the web app, then rerun cairn setup.";
  for (const [code, output, outcome] of [[0, `x\n${admitted}\n`, "admitted"], [0, "member-install: Checked\n", "admitted"], [3, `${pending}\r\n`, "pending"], [0, pending, "failed"], [3, admitted, "failed"],
    [1, pending, "failed"], [3, "member-install: Rerun cairn setup --print-admit-line.", "failed"], [0, "", "failed"]] as const) {
    assert.equal(memberSetupOutcome(code, output), outcome, `${code} ${output}`);
  }
});

void test("member setup retries approval expiry with or without a receipt path", () => {
  const expiry = "member-install: Approval timed out. Rerun setup and approve the new request.";
  assert.equal(memberSetupOutcome(3, expiry), "pending");
  assert.equal(memberSetupOutcome(3, `${expiry} Log: setup-commands.jsonl`), "pending");
  assert.equal(memberSetupOutcome(1, expiry), "failed");
  assert.equal(memberSetupOutcome(1, "member-install: Step timed out. Rerun setup."), "failed");
});
void test("member retries stay within the remaining deadline", async () => {
  const initial = { code: 3, text: "member-install: Approval timed out. Rerun setup and approve the new request." };
  for (const [deadline, expectedWaits, expectedTimeouts] of [
    [5_000, [5_000], []],
    [20_000, [15_000, 5_000], [5_000]],
  ] as const) {
    let elapsed = 0;
    const waits: number[] = [], timeouts: number[] = [];
    const result = await retryMemberSetup(initial, deadline, timeoutMs => {
      timeouts.push(timeoutMs);
      return Promise.resolve(initial);
    }, { now: () => elapsed, wait: milliseconds => {
      waits.push(milliseconds);
      elapsed += milliseconds;
      return Promise.resolve();
    } });
    assert.deepEqual({ waits, timeouts, result }, { waits: expectedWaits, timeouts: expectedTimeouts, result: initial });
  }
});
void test("the member's join name must be its node ID, as the host's approval dialog shows it", () => {
  for (const name of ["web", "web.example.test", ""]) requireJoinName(name, "web");
  assert.throws(() => requireJoinName("uplink.example.test", "web"), /show this member as uplink, not its node ID web/u);
});

void test("member uninstall counts only a host-confirmed revoke of this node", () => {
  requireHostRevoke("Registry revoked: mac-member\nRegistry generation: 2\n", "mac-member");
  for (const output of ["", "Registry unconfirmed: mac-member", "Registry revoked: other\nRegistry generation: 2", "Registry revoked: mac-member\nRegistry generation: 0"]) {
    assert.throws(() => requireHostRevoke(output, "mac-member"));
  }
});

void test("terminal approval rejects a tampered or foreign handoff and requires the CLI admission receipt", () => {
  const key = Buffer.alloc(32, 17);
  const line = "cairn admit --review-research-host 'windows-host' -- 'mac-member' 'sample'\\''join-credential'\n";
  const sealed = sealMemberAdmitLine(line, key, "123-1");
  assert.deepEqual(openMemberAdmitLine(sealed, key, "123-1", "mac-member"), {
    nodeId: "mac-member", reviewResearchHost: "windows-host", secret: "sample'join-credential",
  });
  assert.throws(() => openMemberAdmitLine(sealed, key, "123-2", "mac-member"), /Invalid member approval handoff/u);
  assert.throws(() => openMemberAdmitLine(sealed, key, "123-1", "other-member"), /Invalid member approval handoff/u);
  sealed[sealed.length - 1] = sealed[sealed.length - 1]! ^ 1;
  assert.throws(() => openMemberAdmitLine(sealed, key, "123-1", "mac-member"), /Invalid member approval handoff/u);
  assert.throws(() => openMemberAdmitLine(Buffer.alloc(0), key, "123-1", "mac-member"), /Invalid member approval handoff/u);
  assert.equal(memberAdmissionConfirmed(0, '{"status":"admitted"}\r\n'), true);
  assert.equal(memberAdmissionConfirmed(1, '{"status":"admitted"}\n'), false);
  assert.equal(memberAdmissionConfirmed(0, '{"status":"failed"}\n'), false);
  assert.equal(memberAdmissionConfirmed(0, '{"status":"admitted","nodeId":"mac-member"}\n'), false);
  assert.equal(memberAdmissionConfirmed(0, ""), false);
});

void test("terminal approval runs admit through the installed cairn launcher, not the runner's Node", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-terminal-admit-"));
  try {
    const key = Buffer.alloc(32, 23), handoff = join(folder, "handoff.enc"), summary = join(folder, "summary.md");
    await writeFile(handoff, sealMemberAdmitLine("cairn admit --review-research-host 'windows-host' -- 'mac-member' 'join-credential'\n", key, "77-1"));
    const windows = process.platform === "win32", launcher = join(folder, windows ? "cairn.cmd" : "cairn");
    await writeFile(launcher, windows ? '@if "%1 %2"=="admit --stdin" echo {"status":"admitted"}\r\n'
      : '#!/bin/sh\n[ "$1 $2" = "admit --stdin" ] && /bin/cat >/dev/null && echo \'{"status":"admitted"}\'\n');
    await chmod(launcher, 0o755);
    process.env.CAIRN_INSTALL_HANDOFF_KEY = key.toString("hex");
    await approveMember({ launcher, handoff, run: "77-1", machineName: "mac-member", evidence: join(folder, "evidence", "terminal.log"), summary });
    assert.equal(await readFile(summary, "utf8"), "MEMBER approved machine=mac-member\n");
  } finally { await rm(folder, { recursive: true, force: true }); }
});
