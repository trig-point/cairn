import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { runBackupCommand } from "../src/backup/commands.ts";
import { execFileSync } from "node:child_process";
import { chmod, lstat, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { BACKUP_GITHUB_HTTPS_ORIGIN, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { backupBranch } from "../src/backup/format.ts";
import { runBackupInit, sshKeygenChecksNoPassphrase, type InitDependencies, type InitRequest } from "../src/backup/init.ts";
import { readJob } from "../src/backup/job-file.ts";
import type { KeyDescriptor, KeyDescriptorReading } from "@cairn/host-service";
import { windowsDescriptor } from "./support/windows-descriptor.mts";
import {
  BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  gitIn,
  jobFor,
  makeSandbox,
  NODE_ID,
  remoteTip,
  REPOSITORY,
  roleDirectory,
  runWorker,
  sandboxEnvironment,
  writeJob,
  type Sandbox,
} from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const HOST_KEY_LINE = hostKeyLine(1);

/** A well-formed ed25519 known_hosts line whose 32 key bytes all equal `fill`. */
function hostKeyLine(fill: number): string {
  const lengthOf = (count: number): Buffer => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(count);
    return bytes;
  };
  const keyType = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([lengthOf(keyType.length), keyType, lengthOf(32), Buffer.alloc(32, fill)]);
  return `${BACKUP_GITHUB_SSH_HOST} ssh-ed25519 ${blob.toString("base64")}\n`;
}

function setupRequest(sandbox: Sandbox, role: "canonical" | "app-store" = "canonical", repository = REPOSITORY): Extract<InitRequest, { kind: "setup" }> {
  return { kind: "setup", role, repository, sshKeyPath: sandbox.keyPath, intervalSeconds: 60 };
}

function dependencies(sandbox: Sandbox, overrides: Partial<InitDependencies> = {}): InitDependencies & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    environment: {
      ...sandboxEnvironment(sandbox),
      XDG_CONFIG_HOME: sandbox.configHome,
      XDG_STATE_HOME: sandbox.stateHome,
      AIDB_ROOT: sandbox.aidbRoot,
      CAIRN_CORPUS_WRITE_LOCK_DB: sandbox.writeLockStore,
      CAIRN_DB_PATH: sandbox.appStore,
      CAIRN_BACKUP_LOCAL_REMOTE: sandbox.remote,
    },
    platform: process.platform === "win32" ? "win32" : "darwin",
    readNodeIdentity: () => Promise.resolve({ nodeId: NODE_ID, canonicalNodeId: NODE_ID }),
    knownHostsSource: () => Promise.resolve(HOST_KEY_LINE),
    classifyVisibility: () => Promise.resolve("private"),
    keyHasNoPassphrase: () => Promise.resolve(true),
    keyLoads: () => Promise.resolve({ loads: true }),
    scheduleAfter: () => () => undefined,
    print: (line) => lines.push(line),
    ...overrides,
  };
}

async function jobExists(sandbox: Sandbox, role: "canonical" | "app-store"): Promise<boolean> {
  return lstat(join(roleDirectory(sandbox, role), "job.json")).then(
    () => true,
    () => false,
  );
}

void test("init resolves every path into the job file, creates a missing inbox, and says write access is unproven", options, async () => {
  const sandbox = await makeSandbox();
  await rm(sandbox.inbox, { recursive: true });
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const context = dependencies(sandbox, { knownHostsSource: () => { clock.step(2_100); return Promise.resolve(HOST_KEY_LINE); } });
  const exitCode = await runBackupCommand(["init", "--role", "canonical", "--repository", REPOSITORY, "--ssh-key", sandbox.keyPath, "--interval-seconds", "60"], {
    ...context, environment: { ...context.environment, CAIRN_CORPUS_WRITE_LOCK_DB: undefined },
    init: context, clock, progress: { isTerminal: true, write: text => progress.push(text) },
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" },
  });
  assert.match(progress.join(""), /initializing backup \(2s\)/u);
  assert.equal(clock.pendingTimers(), 0);
  const outcome = { exitCode, jobPath: join(roleDirectory(sandbox, "canonical"), "job.json") };

  assert.equal(outcome.exitCode, 0, context.lines.join("\n"));
  assert.ok((await lstat(sandbox.inbox)).isDirectory(), "the inbox was created");
  const reading = await readJob(outcome.jobPath ?? assert.fail("no job path"));
  assert.ok("job" in reading, JSON.stringify(reading));
  if ("job" in reading) {
    assert.deepEqual(reading.job, {
      ...jobFor(sandbox, "canonical"),
      intervalSeconds: 60,
      knownHostsPath: join(roleDirectory(sandbox, "canonical"), "known_hosts"),
    });
  }
  assert.equal(await readFile(join(roleDirectory(sandbox, "canonical"), "known_hosts"), "utf8"), HOST_KEY_LINE);
  assert.ok(context.lines.includes("read access verified; write access is proven by the first run"));
});

void test("a job written by init backs up on its first run", options, async () => {
  const sandbox = await makeSandbox();
  const outcome = await runBackupInit(setupRequest(sandbox), dependencies(sandbox));

  const run = await runWorker(sandbox, outcome.jobPath ?? assert.fail("no job path"));

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  assert.ok(remoteTip(sandbox, "canonical") !== null);
});

void test("init refuses any remote that is not a GitHub SSH URL", options, async () => {
  const sandbox = await makeSandbox();
  for (const repository of [`${BACKUP_GITHUB_HTTPS_ORIGIN}/backup-owner/backup-store.git`, "git@example.invalid:backup-owner/backup-store.git", REPOSITORY.replace(".git", "")]) {
    const context = dependencies(sandbox);
    const outcome = await runBackupInit(setupRequest(sandbox, "canonical", repository), context);
    assert.equal(outcome.exitCode, 1);
    assert.match(outcome.refusal ?? "", /^repository-not-github-ssh /u);
  }
  assert.equal(await jobExists(sandbox, "canonical"), false);
});

void test("init refuses the corpus repository however its remote is written", options, async () => {
  const sandbox = await makeSandbox();
  gitIn(sandbox.aidbRoot, ["init", "--quiet"]);
  gitIn(sandbox.aidbRoot, ["remote", "add", "origin", `${BACKUP_GITHUB_HTTPS_ORIGIN}/Backup-Owner/Backup-Store`]);

  const outcome = await runBackupInit(setupRequest(sandbox), dependencies(sandbox));

  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.refusal ?? "", /^corpus-remote /u);
  assert.equal(await jobExists(sandbox, "canonical"), false);
});

void test("init refuses a role branch that holds something other than this role's backup", options, async () => {
  const sandbox = await makeSandbox();
  const scratch = join(sandbox.root, "other");
  gitIn(sandbox.root, ["init", "--quiet", scratch]);
  await writeFile(join(scratch, "README.md"), "# someone else's work\n");
  gitIn(scratch, ["add", "README.md"]);
  gitIn(scratch, ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "--quiet", "-m", "theirs"]);
  gitIn(scratch, ["push", "--quiet", sandbox.remote, `HEAD:refs/heads/${backupBranch(NODE_ID, "canonical")}`]);

  const outcome = await runBackupInit(setupRequest(sandbox), dependencies(sandbox));

  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.refusal ?? "", /^remote-not-a-backup /u);
});

void test("a second role's init succeeds on a repository that already holds the first role's branch", options, async () => {
  const sandbox = await makeSandbox();
  const canonical = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, canonical)).exitCode, 0);
  gitIn(sandbox.root, ["--git-dir", sandbox.remote, "symbolic-ref", "HEAD", `refs/heads/${backupBranch(NODE_ID, "canonical")}`]);

  const outcome = await runBackupInit(setupRequest(sandbox, "app-store"), dependencies(sandbox));

  assert.equal(outcome.exitCode, 0);
  assert.equal(await jobExists(sandbox, "app-store"), true);
});

void test("init refuses a public repository and one whose visibility is unknown", options, async () => {
  for (const [answer, refusal] of [["public", "repository-public"], ["unknown", "visibility-unknown"]] as const) {
    const sandbox = await makeSandbox();

    const outcome = await runBackupInit(setupRequest(sandbox), dependencies(sandbox, { classifyVisibility: () => Promise.resolve(answer) }));

    assert.equal(outcome.refusal, refusal);
    assert.equal(await jobExists(sandbox, "canonical"), false);
    assert.equal(remoteTip(sandbox, "canonical"), null);
  }
});

void test("the passphrase check tells a throwaway key without a passphrase from one with", options, async (context) => {
  const sandbox = await makeSandbox();
  const open = join(sandbox.root, "keys", "open");
  const locked = join(sandbox.root, "keys", "locked");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "cairn-test", "-f", open], { windowsHide: true });
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "throwaway passphrase", "-C", "cairn-test", "-f", locked], { windowsHide: true });

  assert.equal(await sshKeygenChecksNoPassphrase(open), true);
  assert.equal(await sshKeygenChecksNoPassphrase(locked), false);
  await context.test("POSIX init refuses the encrypted key", { skip: process.platform === "win32" ? "Windows init uses its ACL and key-loading checks instead of the POSIX passphrase gate" : false }, async () => {
    const outcome = await runBackupInit({ ...setupRequest(sandbox), sshKeyPath: locked }, dependencies(sandbox, { keyHasNoPassphrase: sshKeygenChecksNoPassphrase }));
    assert.match(outcome.refusal ?? "", /^ssh-key-has-passphrase /u);
  });
});

void test("init refuses a key others can read and a key that is a symlink", options, async (context) => {
  const sandbox = await makeSandbox();
  await context.test("POSIX permissions refuse a shared key", { skip: process.platform === "win32" ? "Windows keys are checked through ACLs, not POSIX mode bits" : false }, async () => {
    await chmod(sandbox.keyPath, 0o644);
    assert.match((await runBackupInit(setupRequest(sandbox), dependencies(sandbox))).refusal ?? "", /^ssh-key-permissions /u);
    await chmod(sandbox.keyPath, 0o600);
  });
  await context.test("a file symlink is refused", { skip: fileSymlinkSkip }, async () => {
    const linked = join(sandbox.root, "keys", "linked");
    await symlink(sandbox.keyPath, linked);
    assert.match((await runBackupInit({ ...setupRequest(sandbox), sshKeyPath: linked }, dependencies(sandbox))).refusal ?? "", /^ssh-key-not-regular /u);
  });
});

const USER_SID = "S-1-5-21-1-2-3-1001";
/** What icacls writes for F; it carries FILE_READ_DATA. */
const FULL_CONTROL = 0x1f_01ff;

void test("on Windows init accepts a key only this user, SYSTEM and Administrators can read, and never reads the mode bits", options, async () => {
  const sandbox = await makeSandbox();
  await chmod(sandbox.keyPath, 0o644);
  const read: string[] = [];
  const outcome = await runBackupInit(
    setupRequest(sandbox),
    dependencies(sandbox, {
      platform: "win32",
      readKeyDescriptor: (path) => {
        read.push(path);
        return Promise.resolve(windowsDescriptor({ entries: [
          { type: 0, flags: 0, sid: USER_SID, mask: FULL_CONTROL },
          { type: 0, flags: 0x10, sid: "S-1-5-18", mask: FULL_CONTROL },
          { type: 0, flags: 0x10, sid: "S-1-5-32-544", mask: FULL_CONTROL },
        ] }));
      },
      keyLoads: () => Promise.resolve({ loads: true }),
      keyHasNoPassphrase: () => assert.fail("the POSIX passphrase check does not run on Windows"),
    }),
  );

  assert.equal(outcome.exitCode, 0, outcome.refusal);
  assert.deepEqual(read, [sandbox.keyPath]);
  assert.equal(await jobExists(sandbox, "canonical"), true);
});

void test("on Windows init refuses a key with an allow entry for another principal, even one granting nothing, and names the repair for how the grant arrived", options, async () => {
  const sandbox = await makeSandbox();
  const cases = [
    { entry: { type: 0, flags: 0, sid: "S-1-5-32-545", mask: FULL_CONTROL }, repair: `icacls "${sandbox.keyPath}" /remove:g "*S-1-5-32-545"` },
    { entry: { type: 0, flags: 0, sid: "S-1-1-0", mask: FULL_CONTROL }, repair: `icacls "${sandbox.keyPath}" /remove:g "*S-1-1-0"` },
    { entry: { type: 0, flags: 0, sid: "S-1-1-0", mask: 0 }, repair: `icacls "${sandbox.keyPath}" /remove:g "*S-1-1-0"` },
    { entry: { type: 0, flags: 0x10, sid: "S-1-5-32-545", mask: FULL_CONTROL }, repair: `icacls "${sandbox.keyPath}" /inheritance:r /grant:r "*${USER_SID}:F"` },
  ] as const;
  for (const { entry, repair } of cases) {
    const outcome = await runBackupInit(
      setupRequest(sandbox),
      dependencies(sandbox, {
        platform: "win32",
        readKeyDescriptor: () => Promise.resolve(windowsDescriptor({ entries: [{ type: 0, flags: 0, sid: USER_SID, mask: FULL_CONTROL }, entry] })),
        keyLoads: () => assert.fail("a refused descriptor is not loaded"),
      }),
    );
    assert.match(outcome.refusal ?? "", new RegExp(`^ssh-key-acl-grant ${entry.sid} `, "u"));
    assert.ok((outcome.refusal ?? "").endsWith(`repair: ${repair}`), outcome.refusal);
  }
  assert.equal(await jobExists(sandbox, "canonical"), false);
});

void test("on Windows init refuses an unreadable, missing, null or foreign-owned descriptor, and a DACL with no read for this user, each with its repair", options, async () => {
  const sandbox = await makeSandbox();
  const key = sandbox.keyPath;
  const reset = `icacls "${key}" /reset, then icacls "${key}" /inheritance:r /grant:r "*${USER_SID}:F"`;
  const ownerOnly = `icacls "${key}" /inheritance:r /grant:r "*${USER_SID}:F"`;
  const elevatedUnreadableRepair = `in an elevated shell, takeown /f "${key}" and icacls "${key}" /setintegritylevel M, then run init again`;
  const cases: ReadonlyArray<readonly [KeyDescriptorReading, RegExp, string]> = [
    [{ kind: "unreadable", message: "read-descriptor: Attempted to perform an unauthorized operation." }, /^ssh-key-acl-unreadable /u, elevatedUnreadableRepair],
    [{ kind: "unreadable", message: "the key-acl answer did not parse: {}" }, /^ssh-key-acl-unreadable /u, elevatedUnreadableRepair],
    [windowsDescriptor({ daclPresent: false }), /^ssh-key-acl-missing /u, reset],
    [windowsDescriptor({ daclNull: true, entries: [] }), /^ssh-key-acl-null /u, reset],
    [windowsDescriptor({ owner: "S-1-5-32-544" }), /^ssh-key-owner S-1-5-32-544 /u, `takeown /f "${key}"`],
    [{ kind: "not-regular", what: "reparse point" }, /^ssh-key-not-regular /u, "put the key file itself at that path (not a link or directory), then run init again"],
    [windowsDescriptor({ entries: [] }), /^ssh-key-acl-no-user-read /u, ownerOnly],
    [
      windowsDescriptor({ entries: [{ type: 0, flags: 0, sid: "S-1-5-32-544", mask: FULL_CONTROL }, { type: 0, flags: 0, sid: "S-1-5-18", mask: FULL_CONTROL }] }),
      /^ssh-key-acl-no-user-read /u,
      ownerOnly,
    ],
    [windowsDescriptor({ entries: [{ type: 0, flags: 0, sid: USER_SID, mask: 0x10_0116 }] }), /^ssh-key-acl-no-user-read /u, ownerOnly],
  ];
  for (const [reading, refusal, repair] of cases) {
    const outcome = await runBackupInit(
      setupRequest(sandbox),
      dependencies(sandbox, { platform: "win32", readKeyDescriptor: () => Promise.resolve(reading), keyLoads: () => assert.fail("not loaded") }),
    );
    assert.match(outcome.refusal ?? "", refusal);
    assert.ok((outcome.refusal ?? "").endsWith(`repair: ${repair}`), outcome.refusal);
  }
});

void test("on Windows this user's allow entries must hold the whole generic read set, since the job's Limited task gets nothing through Administrators", options, async () => {
  const sandbox = await makeSandbox();
  const key = sandbox.keyPath;
  const administrators = { type: 0, flags: 0, sid: "S-1-5-32-544", mask: FULL_CONTROL } as const;
  const userWith = (...masks: number[]) => masks.map((mask) => ({ type: 0, flags: 0, sid: USER_SID, mask }) as const);
  const partial = (held: string): string => `ssh-key-unusable "${key}" grants this user only part of what a read open asks for (${held} of 0x120089), and the job's task cannot take the rest from Administrators; repair: icacls "${key}" /grant:r "*${USER_SID}:R", then run init again`;
  const cases: ReadonlyArray<readonly [string, readonly number[], string | undefined]> = [
    ["exactly FILE_GENERIC_READ", [0x12_0089], undefined],
    ["GENERIC_READ", [0x8000_0000], undefined],
    ["the read set split across two entries", [0x2_0001, 0x10_0088], undefined],
    ["read data only", [0x1], partial("0x1")],
    ["everything but READ_CONTROL", [0x10_0089], partial("0x100089")],
  ];
  for (const [what, masks, expected] of cases) {
    const outcome = await runBackupInit(
      setupRequest(sandbox),
      dependencies(sandbox, {
        platform: "win32",
        readKeyDescriptor: () => Promise.resolve(windowsDescriptor({ entries: [administrators, ...userWith(...masks)] })),
        keyLoads: () => (expected === undefined ? Promise.resolve({ loads: true }) : assert.fail(`${what}: a refused descriptor is not loaded`)),
      }),
    );
    assert.equal(outcome.refusal, expected, what);
  }
});

void test("on Windows a key that does not load gets the repair for what was observed: a passphrase, or else diagnosis", options, async () => {
  const sandbox = await makeSandbox();
  const key = sandbox.keyPath;
  const cases: ReadonlyArray<readonly [string, string]> = [
    [`Load key "${key}": incorrect passphrase supplied to decrypt private key`, "the key needs a passphrase and the job has no agent; repair: point init at a key without a passphrase (or remove it with ssh-keygen -p), then run init again"],
    ["ssh-keygen exited 255", "the key needs diagnosis: its access control list passes every check here, so run ssh-keygen -y -f on it to see why it does not load"],
  ];
  for (const [detail, suffix] of cases) {
    const outcome = await runBackupInit(
      setupRequest(sandbox),
      dependencies(sandbox, { platform: "win32", readKeyDescriptor: () => Promise.resolve(windowsDescriptor()), keyLoads: () => Promise.resolve({ loads: false, detail }) }),
    );
    assert.equal(outcome.refusal, `ssh-key-unusable "${key}" does not load with an empty passphrase (${detail}); ${suffix}`);
  }
});

void test("on Windows a mandatory label above medium integrity, or any label shape but one plain label, is refused before any load with the elevated relabel repair", options, async () => {
  const sandbox = await makeSandbox();
  const key = sandbox.keyPath;
  const label = (type: number, flags: number, sid: string, mask: number) => ({ type, flags, sid, mask }) as const;
  const refused = (named: string): string =>
    `ssh-key-acl-unproven mandatory label on "${key}" (${named}) is not one label at or below medium integrity, so the key is not proven readable for the job's task; repair: in an elevated shell, icacls "${key}" /setintegritylevel M`;
  const cases: ReadonlyArray<readonly [string, KeyDescriptor["label"], string]> = [
    ["a High no-read-up label over this user's plain full control", [label(0x11, 0x0, "S-1-16-12288", 0x2)], refused("ACE type 0x11, flags 0x0, S-1-16-12288, policy 0x2")],
    ["a High label with the default no-write-up policy", [label(0x11, 0x0, "S-1-16-12288", 0x1)], refused("ACE type 0x11, flags 0x0, S-1-16-12288, policy 0x1")],
    ["a System label", [label(0x11, 0x0, "S-1-16-16384", 0x3)], refused("ACE type 0x11, flags 0x0, S-1-16-16384, policy 0x3")],
    ["one step above medium", [label(0x11, 0x0, "S-1-16-8448", 0x2)], refused("ACE type 0x11, flags 0x0, S-1-16-8448, policy 0x2")],
    ["an inherit-only medium label", [label(0x11, 0x8 | 0x1, "S-1-16-8192", 0x1)], refused("ACE type 0x11, flags 0x9, S-1-16-8192, policy 0x1")],
    ["two labels", [label(0x11, 0x0, "S-1-16-8192", 0x1), label(0x11, 0x0, "S-1-16-4096", 0x1)], refused("ACE type 0x11, flags 0x0, S-1-16-8192, policy 0x1; ACE type 0x11, flags 0x0, S-1-16-4096, policy 0x1")],
    ["an entry of another type in the label list", [label(0x12, 0x0, "", 0x0)], refused("ACE type 0x12, flags 0x0, no SID, policy 0x0")],
    ["a label SID that is not an integrity level", [label(0x11, 0x0, "S-1-5-18", 0x1)], refused("ACE type 0x11, flags 0x0, S-1-5-18, policy 0x1")],
  ];
  for (const [what, entries, expected] of cases) {
    const outcome = await runBackupInit(
      setupRequest(sandbox),
      dependencies(sandbox, { platform: "win32", readKeyDescriptor: () => Promise.resolve(windowsDescriptor({ label: entries })), keyLoads: () => assert.fail(`${what}: refused before any load`) }),
    );
    assert.equal(outcome.refusal, expected, what);
  }
  assert.equal(await jobExists(sandbox, "canonical"), false);
});

void test("on Windows a plain allow may carry inheritance flags that still apply it to the key", options, async () => {
  const sandbox = await makeSandbox();
  let loads = 0;
  const outcome = await runBackupInit(
    setupRequest(sandbox),
    dependencies(sandbox, {
      platform: "win32",
      readKeyDescriptor: () => Promise.resolve(windowsDescriptor({ entries: [{ type: 0, flags: 0x1 | 0x2 | 0x4 | 0x10, sid: USER_SID, mask: 0x12_0089 }] })),
      keyLoads: () => {
        loads += 1;
        return Promise.resolve({ loads: true });
      },
    }),
  );
  assert.equal(outcome.exitCode, 0, outcome.refusal);
  assert.equal(loads, 1);
});

void test("the canonical role needs the canonical node; the app-store role does not", options, async () => {
  const sandbox = await makeSandbox();
  const elsewhere = { readNodeIdentity: () => Promise.resolve({ nodeId: NODE_ID, canonicalNodeId: "jetliner" }) };

  assert.match((await runBackupInit(setupRequest(sandbox), dependencies(sandbox, elsewhere))).refusal ?? "", /^not-canonical /u);
  assert.equal((await runBackupInit(setupRequest(sandbox, "app-store"), dependencies(sandbox, elsewhere))).exitCode, 0);
});

void test("refreshing known hosts rewrites only that role's file", options, async () => {
  const sandbox = await makeSandbox();
  assert.equal((await runBackupInit(setupRequest(sandbox), dependencies(sandbox))).exitCode, 0);
  assert.equal((await runBackupInit(setupRequest(sandbox, "app-store"), dependencies(sandbox))).exitCode, 0);
  const rotated = hostKeyLine(2);

  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const context = dependencies(sandbox, { knownHostsSource: () => { clock.step(2_100); return Promise.resolve(rotated); } });
  const exitCode = await runBackupCommand(["init", "--role", "app-store", "--refresh-known-hosts"], {
    ...context, environment: { ...context.environment, CAIRN_CORPUS_WRITE_LOCK_DB: undefined }, init: context, clock,
    progress: { isTerminal: true, write: text => progress.push(text) }, wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" },
  });
  assert.match(progress.join(""), /refreshing backup hosts \(2s\)/u);
  assert.equal(clock.pendingTimers(), 0);
  const outcome = { exitCode };

  assert.equal(outcome.exitCode, 0);
  assert.equal(await readFile(join(roleDirectory(sandbox, "app-store"), "known_hosts"), "utf8"), rotated);
  assert.equal(await readFile(join(roleDirectory(sandbox, "canonical"), "known_hosts"), "utf8"), HOST_KEY_LINE);
});
