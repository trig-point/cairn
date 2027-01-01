import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acceptedOwnersOnce, confirmAcceptedOwner, listenerFailureExit, listenerFailureReason, lsofAcceptedOwners, OWNER_CEILING_MS, parseOwnerCeilingMs, procAcceptedRow, procHolders, procOwners } from "../src/seat-listener-owner.ts";
import * as listenerOwner from "../src/seat-listener-owner.ts";
import { netstatAcceptedPid, tasklistUser, windowsOwnerReader } from "../src/seat-listener-owner-windows.ts";

const connection = { host: "127.0.0.1", port: 4141, localPort: 50000 };
const accepted = "n127.0.0.1:4141->127.0.0.1:50000";
const guardSide = "n127.0.0.1:50000->127.0.0.1:4141";

void test("refuses a missing owner ceiling argument", () => {
  assert.equal(parseOwnerCeilingMs(undefined), undefined);
});

void test("refuses a malformed owner ceiling argument", () => {
  const malformed = ["", "--", "2.5", "2e3", " 2000", "2000\n", "0x7d0", "9007199254740992"];
  assert.deepEqual(malformed.map(parseOwnerCeilingMs), malformed.map(() => undefined));
});

void test("refuses a zero owner ceiling", () => {
  assert.equal(parseOwnerCeilingMs("0"), undefined);
});

void test("refuses a negative owner ceiling", () => {
  assert.equal(parseOwnerCeilingMs("-1"), undefined);
});

void test("uses a valid owner ceiling argument", () => {
  assert.equal(parseOwnerCeilingMs("2000"), 2_000);
});

void test("reads the accepted end's owners from lsof and ignores the guard's own end", () => {
  for (const [output, owners] of [
    [`p10\nu501\nf13\n${guardSide}\np20\nu501\nf9\n${accepted}\n`, [501]],
    [`p10\nu501\nf13\n${guardSide}\n`, []],
    [`p20\nu501\nf9\n${accepted}\np21\nu502\nf9\n${accepted}\n`, [501, 502]],
    [`p20\nf9\n${accepted}\n`, undefined],
    [`p10\nu501\nf13\n${accepted}\n`, []],
  ] as const) assert.deepEqual(lsofAcceptedOwners(output, connection, 10), owners);
  assert.deepEqual(lsofAcceptedOwners("p20\nu501\nn[::1]:4141->[::1]:50000\n", { ...connection, host: "::1" }, 10), [501]);
});

void test("reads the accepted row from /proc/net and waits for accept", () => {
  const row = (local: string, remote: string, uid: number, inode = 9, state = "01") => `0: ${local} ${remote} ${state} 0:0 00:0 0 ${uid} 0 ${inode}`;
  const accepted = row("0100007F:102D", "0100007F:C350", 1001);
  const mapped = "0000000000000000FFFF00000100007F";
  for (const [table, found] of [
    [[row("0100007F:C350", "0100007F:102D", 1000), accepted], { uid: 1001, inode: "9" }],
    [[row("0100007F:102D", "0100007F:C350", 1000, 0)], null],
    [[row("0100007F:102D", "0100007F:C350", 1001, 9, "0A")], null],
    [[accepted, accepted], { uid: 1001, inode: "9" }],
    [[accepted, row("0100007F:102D", "0100007F:C350", 1001, 10)], undefined],
    [[row("0100007F:102D", "0100007F:C350", 1001, Number.NaN)], undefined],
    [[row(`${mapped}:102D`, `${mapped}:C350`, 1002)], { uid: 1002, inode: "9" }],
  ] as const) assert.deepEqual(procAcceptedRow(["sl local_address", ...table].join("\n"), connection), found);
  const loopback6 = "00000000000000000000000001000000";
  assert.deepEqual(procAcceptedRow(row(`${loopback6}:102D`, `${loopback6}:C350`, 7), { ...connection, host: "::1" }), { uid: 7, inode: "9" });
});

void test("confirms a listener when the same socket row appears twice", async () => {
  const row = "0: 0100007F:102D 0100007F:C350 01 0:0 00:0 0 501 0 9";
  const readOwners = (text: string) => () => {
    const found = procAcceptedRow(`${text}\n${text}`, connection);
    return Promise.resolve(found === undefined ? undefined : found === null ? [] : procOwners(found, 501, () => [501]));
  };
  assert.equal(await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS, readOwners(row), () => 0), true);
  assert.equal(await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS,
    readOwners(row.replace("501 0 9", "502 0 9")), () => 0), false);
});

void test("decides Linux owners from the accepted row and the visible holders", () => {
  const own = { uid: 1000, inode: "9" };
  for (const [row, holders, owners] of [
    [{ uid: 1001, inode: "9" }, [1000], [1001]],
    [own, [], []],
    [own, [1000], [1000, 1000]],
    [own, [1000, 0], [1000, 1000, 0]],
    [own, undefined, undefined],
  ] as const) assert.deepEqual(procOwners(row, 1000, () => holders), owners);
});

void test("finds the holders of a socket inode under a /proc root", { skip: process.platform === "win32" ? "the owner check reads /proc only on Linux" : false }, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-proc-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const holder = (pid: string, links: string[], status?: string) => {
    mkdirSync(join(root, pid, "fd"), { recursive: true });
    links.forEach((target, fd) => symlinkSync(target, join(root, pid, "fd", String(fd))));
    if (status !== undefined) writeFileSync(join(root, pid, "status"), status);
  };
  holder("10", ["socket:[9]"], "Uid:\t1000\t1000\t1000\t1000\n");
  holder("20", ["pipe:[3]", "socket:[9]"], "Name:\tgateway\nUid:\t1000\t1001\t1000\t1000\n");
  holder("30", ["socket:[8]"], "Uid:\t1002\t1002\t1002\t1002\n");
  mkdirSync(join(root, "self"));
  assert.deepEqual(procHolders("9", 10, root), [1001]);
  assert.deepEqual(procHolders("7", 10, root), []);
  holder("40", ["socket:[9]"]);
  assert.deepEqual(procHolders("9", 10, root), [1001]);
  // Holder 20 runs as another effective uid, so skipping reaped holder 40 must still refuse the reading.
  const reading = () => procOwners({ uid: 1000, inode: "9" }, 1000, () => procHolders("9", 10, root));
  assert.deepEqual(reading(), [1000, 1001]);
  assert.equal(await confirmAcceptedOwner(connection, 1000, () => true, OWNER_CEILING_MS, () => Promise.resolve(reading()), () => 0, () => Promise.resolve()), false);
  holder("50", ["socket:[9]"]);
  mkdirSync(join(root, "50", "status"));
  assert.equal(procHolders("9", 10, root), undefined);
  rmSync(join(root, "50"), { recursive: true });
  holder("60", ["socket:[9]"], "Name:\tno-uid\n");
  assert.equal(procHolders("9", 10, root), undefined);
});

void test("confirms only when every visible holder is this account, within the ceiling", async () => {
  const reads = (...answers: (number[] | undefined)[]) => () => Promise.resolve(answers.shift());
  const open = () => true;
  const now = () => 0;
  const resume = () => Promise.resolve();
  assert.equal(await confirmAcceptedOwner(connection, 501, open, OWNER_CEILING_MS, reads([], [501]), now, resume), true);
  assert.equal(await confirmAcceptedOwner(connection, 501, open, OWNER_CEILING_MS, reads([501, 502]), now, resume), false);
  assert.equal(await confirmAcceptedOwner(connection, 501, open, OWNER_CEILING_MS, reads(undefined), now, resume), false);
  assert.equal(await confirmAcceptedOwner(connection, 501, () => false, OWNER_CEILING_MS, reads([501]), now, resume), false);
  assert.equal(await confirmAcceptedOwner(connection, 501, open, OWNER_CEILING_MS, () => Promise.reject(new Error("unreadable")), now, resume), false);
});

void test("confirms a same-account holder first visible after 2.5 seconds", async () => {
  for (const [owner, expected] of [[501, true], [502, false]] as const) {
    let clock = 0;
    const readOwners = () => Promise.resolve(clock < 2_500 ? [] : [owner]);
    const pause = () => { clock += 500; return Promise.resolve(); };
    assert.equal(await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS, readOwners, () => clock, pause), expected);
    assert.equal(clock, 2_500);
  }
});

void test("refuses when no holder becomes visible within ten seconds", async () => {
  let clock = 0;
  const pause = () => {
    assert.ok(clock < 10_000, "polled after the owner deadline");
    clock = clock === 0 ? 9_999 : 10_001;
    return Promise.resolve();
  };
  let polls = 0;
  const readOwners = () => { polls++; return Promise.resolve([]); };
  assert.equal(await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS, readOwners, () => clock, pause), false);
  assert.equal(polls, 2);

  clock = 0;
  const ownerAfterDeadline = () => { clock = 10_001; return Promise.resolve([501]); };
  assert.equal(await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS, ownerAfterDeadline, () => clock), false);
});

void test("refuses when the socket closes while waiting for a holder", async () => {
  let clock = 0;
  const readOwners = () => Promise.resolve(clock === 0 ? [] : [501]);
  const pause = () => { clock += 25; return Promise.resolve(); };
  assert.equal(await confirmAcceptedOwner(connection, 501, () => clock === 0, OWNER_CEILING_MS, readOwners, () => clock, pause), false);
  assert.equal(clock, 25);
});

void test("reports why listener ownership was refused", async () => {
  let clock = 0;
  for (const [reading, open, expected, late] of [
    [() => Promise.resolve([502]), () => true, "wrong owner", false],
    [() => Promise.resolve(undefined), () => true, "owner reading unavailable", false],
    [() => Promise.reject(new Error("private detail")), () => true, "owner reading failed", false],
    [() => Promise.resolve([501]), () => false, "connection closed", false],
    [() => Promise.resolve([]), () => true, "owner not visible before deadline", false],
    [() => { clock = OWNER_CEILING_MS + 1; return Promise.resolve([501]); }, () => true, "owner not visible before deadline", true],
  ] as const) {
    clock = 0;
    let reason: string | undefined;
    const confirmed = await confirmAcceptedOwner(connection, 501, open, OWNER_CEILING_MS, reading,
      () => clock, () => { clock = OWNER_CEILING_MS; return Promise.resolve(); }, value => { reason = value; });
    assert.equal(confirmed, false);
    assert.equal(reason, expected);
    if (expected === "owner not visible before deadline") assert.equal(clock, OWNER_CEILING_MS + (late ? 1 : 0));
  }
});

void test("reports a synchronous owner-reader failure without exposing its error", async () => {
  let reason: string | undefined;
  const confirmed = await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS,
    () => { throw new Error("private detail"); }, () => 0, () => Promise.resolve(), value => { reason = value; });
  assert.equal(confirmed, false);
  assert.equal(reason, "owner reading failed");
});

void test("reports Linux reader failures through listener confirmation", { skip: process.platform === "win32" }, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-proc-reason-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "20", "fd"), { recursive: true });
  symlinkSync("socket:[9]", join(root, "20", "fd", "1"));
  writeFileSync(join(root, "20", "status"), "Name:\tno-uid\n");
  const row = "0: 0100007F:102D 0100007F:C350 01 0:0 00:0 0 1000 0 9";
  for (const [table, expected] of [
    [`${row}\n${row.replace("1000 0 9", "1000 0 10")}`, "ambiguous socket rows"],
    [`${row}\n${row.replace("1000 0 9", "1001 0 9")}`, "ambiguous socket rows"],
    [row.replace("1000 0 9", "bad 0 9"), "malformed socket row"],
    [row, "socket holder unreadable"],
  ] as const) {
    let reason: string | undefined;
    const reading = (target: typeof connection, account: number, remaining: number, report: (value: listenerOwner.ListenerFailureReason) => void) =>
      acceptedOwnersOnce(target, account, remaining, report, { table, root, self: 10 });
    const confirmed = await confirmAcceptedOwner(connection, 1000, () => true, OWNER_CEILING_MS, reading,
      () => 0, () => Promise.resolve(), value => { reason = value; });
    assert.equal(confirmed, false);
    assert.equal(reason, expected);
  }
});

void test("listener failure exit codes preserve each fixed reason", () => {
  const reasons = ["owner reading unavailable", "owner reading failed", "wrong owner", "owner not visible before deadline",
    "ambiguous socket rows", "malformed socket row", "socket holder unreadable",
    "account unavailable", "invalid owner deadline", "invalid connection"] as const;
  assert.deepEqual(listenerOwner.LISTENER_FAILURE_MESSAGES,
    reasons.map(reason => `Seat route listener could not be confirmed: ${reason}`));
  assert.equal(Object.isFrozen(listenerOwner.LISTENER_FAILURE_MESSAGES), true);
  for (const [index, reason] of reasons.entries()) {
    const code = 200 + index;
    assert.equal(listenerFailureExit(reason), code);
    assert.equal(listenerFailureReason(code), reason);
    assert.equal(listenerOwner.listenerFailureMessage(code), `Seat route listener could not be confirmed: ${reason}`);
  }
  assert.equal(listenerOwner.listenerFailureMessage(120), undefined);
  assert.equal(listenerOwner.listenerFailureMessage(125), undefined);
  assert.equal(listenerFailureReason(120), undefined);
  assert.equal(listenerFailureReason(125), undefined);
  assert.equal(listenerFailureReason(210), undefined);
  assert.equal(listenerFailureReason(null), undefined);
  assert.equal(listenerFailureExit("connection closed"), 122);
});

void test("rejects another account without a second owner reading", async () => {
  let reads = 0;
  let reason: string | undefined;
  const confirmed = await confirmAcceptedOwner(connection, 501, () => true, OWNER_CEILING_MS,
    () => { reads += 1; return Promise.resolve([502]); }, () => 0, () => assert.fail("unexpected pause"), value => { reason = value; });
  assert.equal(confirmed, false);
  assert.equal(reason, "wrong owner");
  assert.equal(reads, 1);
});

// Captured from netstat -ano and tasklist /V /FO CSV /NH on Windows 11, with the account renamed.
const netstat = "\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n" +
  "  TCP    0.0.0.0:22             0.0.0.0:0              LISTENING       4464\r\n" +
  "  TCP    127.0.0.1:4141         0.0.0.0:0              LISTENING       5444\r\n" +
  "  TCP    127.0.0.1:4141         127.0.0.1:50000        ESTABLISHED     5444\r\n" +
  "  TCP    127.0.0.1:50000        127.0.0.1:4141         ESTABLISHED     6000\r\n";
const netstat6 = "  Proto  Local Address          Foreign Address        State           PID\r\n" +
  "  TCP    [::]:22                [::]:0                 LISTENING       4464\r\n" +
  "  TCP    [::1]:4141             [::1]:50000            ESTABLISHED     5444\r\n";
const consoleTask = "\"node.exe\",\"5444\",\"Console\",\"1\",\"59,084 K\",\"Unknown\",\"HOST\\Alice\",\"0:00:00\",\"N/A\"\r\n";
const sshdTask = "\"sshd.exe\",\"4464\",\"Services\",\"0\",\"7,668 K\",\"Unknown\",\"N/A\",\"0:00:04\",\"N/A\"\r\n";
const noTask = "INFO: No tasks are running which match the specified criteria.\r\n";

void test("reads the one netstat row for the accepted end and refuses an ambiguous or unnamed one", () => {
  const row = "  TCP    127.0.0.1:4141         127.0.0.1:50000        ESTABLISHED     ";
  for (const [output, pid] of [
    [netstat, 5444],
    [netstat.replaceAll("ESTABLISHED", "HERGESTELLT"), 5444],
    [netstat.replace("127.0.0.1:50000        ESTABLISHED", "127.0.0.1:50001        ESTABLISHED"), null],
    [`${row}5444\r\n${row}5444\r\n`, undefined],
    [`${row}0\r\n`, undefined],
    [`${row}10\r\n`, undefined],
    [`${row}\r\n`, undefined],
  ] as const) assert.equal(netstatAcceptedPid(output, connection, 10), pid, output);
  assert.equal(netstatAcceptedPid(netstat6, { ...connection, host: "::1" }, 10), 5444);
});

void test("reads only a domain user from one tasklist row for the asked PID", () => {
  for (const [output, pid, user] of [
    [consoleTask, 5444, "HOST\\Alice"],
    [consoleTask.replace("Alice", "Al?ce"), 5444, undefined],
    [sshdTask, 4464, undefined],
    [noTask, 5444, undefined],
    [consoleTask, 5445, undefined],
    [consoleTask + consoleTask, 5444, undefined],
    [consoleTask.replace(",\"N/A\"", ""), 5444, undefined],
    [consoleTask.replace("HOST\\Alice", "Alice"), 5444, undefined],
    ["node.exe,5444\r\n", 5444, undefined],
  ] as const) assert.equal(tasklistUser(output, pid), user, output);
});

void test("confirms a Windows listener only when the same row names one PID before and after its user is read", async () => {
  const other = netstat.replaceAll("5444", "7000");
  for (const [tables, task, owners] of [
    [[netstat, netstat], consoleTask, ["HOST\\Alice"]],
    [[netstat, other], consoleTask, undefined],
    [[netstat, undefined], consoleTask, undefined],
    [[undefined], consoleTask, undefined],
    [[netstat, netstat], undefined, undefined],
    [[netstat6], consoleTask, []],
  ] as const) {
    const left: (string | undefined)[] = [...tables];
    const read = windowsOwnerReader("C:\\Windows\\System32", 10,
      (_directory, name) => Promise.resolve(name.startsWith("netstat") ? left.shift() : task));
    assert.deepEqual(await read(connection, "HOST\\Alice", OWNER_CEILING_MS), owners);
  }
  const another = () => Promise.resolve(["host\\mallory"]);
  assert.equal(await confirmAcceptedOwner(connection, "HOST\\Alice", () => true, OWNER_CEILING_MS, another, () => 0), false);
});
