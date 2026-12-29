import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { withSharedPowerShell, type SharedPowerShellReport } from "@cairn/host-service";
import { windowsDescriptor } from "./support/windows-descriptor.mts";
import { exclusiveCorpusMove, requirePrivateFile } from "../src/corpus-files.ts";
import { legacyCorpusFileIsPrivate } from "../src/corpus-older-install.ts";
import { parseCorpusPending, readCorpusPending } from "../src/corpus-pending.ts";
import { moveWindowsCorpus } from "../src/windows-corpus-files.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import * as preflight from "../src/corpus-preflight.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const template = createBootstrapTemplate();
const fullControl = windowsDescriptor().descriptor.entries[0]!;

async function scratch(body: (root: string) => Promise<void>): Promise<void> {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-windows-corpus-"));
  try { await body(root); } finally { await rm(root, { recursive: true, force: true }); }
}

void test("Windows move maps only measured collision and cross-device codes, and binds paths outside both trees", options, async () => {
  await scratch(async (root) => {
    const source = join(root, "source ' café"); const target = join(root, "target");
    await mkdir(source);
    for (const [code, expected] of [[183, "CORPUS_PATH_EXISTS"], [80, "CORPUS_PATH_EXISTS"], [17, "CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE"], [5, "CORPUS_MOVE_FAILED:5"], [32, "CORPUS_MOVE_FAILED:32"], [123, "CORPUS_MOVE_FAILED:123"]] as const) {
      const windowsRunner = (args: readonly string[], input: string, cwd: string) => {
        assert.equal(cwd, dirname(source)); assert.deepEqual(JSON.parse(input), { source, destination: target });
        const script = readFileSync(args.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
        assert.match(script, /MoveFileExW\(source, destination, 8\)/u);
        assert.ok(!script.includes(source));
        return Promise.resolve({ exitCode: 0, stdout: `cairn-corpus-move:{"success":false,"error":${code}}\n`, stderr: "" });
      };
      await assert.rejects(exclusiveCorpusMove(source, target, "win32", undefined, { windowsRunner }), new RegExp(expected));
      assert.ok((await lstat(source)).isDirectory()); await assert.rejects(lstat(target), { code: "ENOENT" });
    }
    for (const stdout of ["", "garbage", "cairn-corpus-move:{}", 'cairn-corpus-move:{"success":true,"error":5}', 'cairn-corpus-move:{"success":false,"error":0}', 'cairn-corpus-move:{"success":false,"error":"183"}', 'cairn-corpus-move:{"success":true,"error":0}\ncairn-corpus-move:{"success":true,"error":0}']) {
      await assert.rejects(exclusiveCorpusMove(source, target, "win32", undefined, { windowsRunner: () => Promise.resolve({ exitCode: 0, stdout, stderr: "" }) }), /CORPUS_MOVE_UNCONFIRMED/u);
    }
    await assert.rejects(exclusiveCorpusMove(source, target, "win32", undefined, { windowsRunner: () => Promise.resolve({ exitCode: 1, stdout: 'cairn-corpus-move:{"success":true,"error":0}', stderr: "failure" }) }), /CORPUS_MOVE_UNCONFIRMED/u);
  });
});

void test("an Administrators-owned corpus file counts as this account's only in an elevated process, and never in strict mode", options, async () => {
  await scratch(async (root) => {
    const path = join(root, "config.json");
    await writeFile(path, "{}", { mode: 0o600 });
    const administrators = "S-1-5-32-544";
    const privateEntries = ["S-1-5-18", administrators, fullControl.sid].map((sid) => ({ ...fullControl, sid }));
    const owned = (owner: string, elevated?: boolean) =>
      windowsDescriptor({ owner, entries: privateEntries, ...(elevated === undefined ? {} : { elevated }) });
    const userOwner = fullControl.sid;
    const cases = [
      ["this user, not elevated", owned(userOwner), false],
      ["this user, elevated", owned(userOwner, true), false],
      ["Administrators, elevation not reported", owned(administrators), false],
      ["Administrators, not elevated", owned(administrators, false), false],
      ["Administrators, elevated", owned(administrators, true), false],
      ["strict: this user, elevated", owned(userOwner, true), true],
      ["strict: Administrators, elevated", owned(administrators, true), true],
    ] as const;
    const observed: [string, string][] = [];
    for (const [name, reading, strict] of cases) {
      const accepted = strict ? legacyCorpusFileIsPrivate(reading)
        : await requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE", "win32", () => Promise.resolve(reading)).then(() => true, () => false);
      observed.push([name, accepted ? "accepted" : "refused"]);
    }
    // Written from the CAI-6340 rule: an Administrators owner is this account's only under an elevated token, and the
    // strict legacy check accepts this user alone.
    assert.deepEqual(Object.fromEntries(observed), {
      "this user, not elevated": "accepted",
      "this user, elevated": "accepted",
      "Administrators, elevation not reported": "refused",
      "Administrators, not elevated": "refused",
      "Administrators, elevated": "accepted",
      "strict: this user, elevated": "accepted",
      "strict: Administrators, elevated": "refused",
    });
  });
});

void test("Windows file and pending reads share the DACL policy and preserve refusal codes", options, async () => {
  await scratch(async (root) => {
    const path = join(root, "private.json");
    const record = { version: 1, completed: false, phase: "preparation", nodeId: "host", remote: "remote", root: join(root, "final"), temporary: join(root, "stage"), device: "1", inode: "9007199254740993", template, commit: null, tree: null };
    await writeFile(path, JSON.stringify(record), { mode: 0o644 });
    for (const accepted of [windowsDescriptor(), windowsDescriptor({ owner: "S-1-5-32-544", elevated: true, entries: ["S-1-5-18", "S-1-5-32-544", fullControl.sid].map((sid) => ({ ...fullControl, sid, flags: 16 })) }), windowsDescriptor({ entries: [fullControl, { ...fullControl, sid: "foreign", type: 1 }] })]) {
      const read = () => Promise.resolve(accepted);
      await requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE", "win32", read);
      assert.deepEqual(await readCorpusPending(path, template, "win32", read), parseCorpusPending(JSON.stringify(record), template));
    }
    const refused = [windowsDescriptor({ owner: "foreign" }), windowsDescriptor({ daclPresent: false }), windowsDescriptor({ daclNull: true }), windowsDescriptor({ readable: false }), windowsDescriptor({ entries: [fullControl, { ...fullControl, sid: "foreign" }] }), windowsDescriptor({ entries: [fullControl, { ...fullControl, sid: "foreign", flags: 16, mask: 2 }] }), windowsDescriptor({ entries: [{ ...fullControl, type: 9 }] }), windowsDescriptor({ entries: [{ ...fullControl, flags: 8 }] }), { kind: "not-regular", what: "reparse point" }, { kind: "unreadable", message: "failed" }] as const;
    for (const result of refused) {
      const read = () => Promise.resolve(result);
      for (const code of ["CORPUS_KEY_UNSAFE", "CORPUS_CONFIG_UNSAFE", "CORPUS_PUBLISHER_CONFIG_UNSAFE", "CORPUS_KNOWN_HOSTS_UNSAFE"] as const) await assert.rejects(requirePrivateFile(path, code, "win32", read), new RegExp(code));
      await assert.rejects(readCorpusPending(path, template, "win32", read), /CORPUS_PENDING_UNSAFE/u);
    }
    await assert.rejects(requirePrivateFile(path, "CORPUS_KEY_UNSAFE", "darwin"), /CORPUS_KEY_UNSAFE/u);
    await chmod(path, 0o600); await requirePrivateFile(path, "CORPUS_KEY_UNSAFE", "darwin");
    await writeFile(path, ""); await assert.rejects(readCorpusPending(path, template, "win32", () => Promise.resolve(windowsDescriptor())), /CORPUS_PENDING_UNSAFE/u);
    await rm(path); assert.equal(await readCorpusPending(path, template, "win32", () => Promise.resolve(windowsDescriptor())), undefined);
  });
});

type HostAnswer = Readonly<{ exitCode: number; stdout: string; stderr: string }>;

function scriptHost(answer: HostAnswer | "silent" | undefined) {
  return () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const events = new EventEmitter();
    let exited = false;
    const kill = () => {
      if (exited) return false;
      exited = true;
      queueMicrotask(() => events.emit("exit"));
      return true;
    };
    stdin.on("data", (chunk: Buffer) => {
      if (answer === undefined) { kill(); return; }
      if (answer === "silent") return;
      const { id } = JSON.parse(chunk.toString("utf8")) as { id: number };
      stdout.write(`cairn-task-result:${JSON.stringify({ id, ...answer })}\n`);
    });
    return { stdin, stdout, stderr, kill, on: events.on.bind(events) };
  };
}

void test("private file checks use the open PowerShell session and refuse when it answers nothing usable", options, async () => {
  await scratch(async (root) => {
    const path = join(root, "private.json");
    await writeFile(path, "{}");
    const { descriptor } = windowsDescriptor();
    const framed = { status: "read", reparse: false, directory: false, ...descriptor, label: "none" };
    const good = { exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(framed)}\n`, stderr: "" };
    const reports: SharedPowerShellReport[] = [];
    const inSession = <Result,>(answer: HostAnswer | "silent" | undefined, work: () => Promise<Result>) =>
      withSharedPowerShell(work, {
        platform: "win32",
        startProcess: scriptHost(answer),
        ...(answer === "silent" ? { ceiling: (_milliseconds: number, expire: () => void) => {
          let cancelled = false;
          queueMicrotask(() => { if (!cancelled) expire(); });
          return () => { cancelled = true; };
        } } : {}),
        report: (report) => { reports.push(report); },
      });
    await inSession(good, async () => {
      await requirePrivateFile(path, "CORPUS_KEY_UNSAFE", "win32");
      await requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE", "win32");
    });
    assert.deepEqual(reports.map(({ requests, starts }) => ({ requests, starts })), [{ requests: 2, starts: 1 }]);
    for (const answer of [undefined, "silent", { exitCode: 0, stdout: "", stderr: "" }, { exitCode: 1, stdout: "", stderr: "Access is denied." }] as const) {
      await inSession(answer, () => assert.rejects(requirePrivateFile(path, "CORPUS_KEY_UNSAFE", "win32"), /CORPUS_KEY_UNSAFE/u));
    }
    assert.deepEqual(reports.slice(1).map(({ requests, starts }) => ({ requests, starts })), Array.from({ length: 4 }, () => ({ requests: 1, starts: 1 })));
  });
});

void test("Windows discovery accepts executable PATHEXT entries, refuses scripts and preserves POSIX discovery", options, async () => {
  const checked: string[] = [];
  const check = (path: string) => { checked.push(path); return path.toLowerCase().endsWith(".exe") ? Promise.resolve() : Promise.reject(new Error("absent")); };
  assert.equal(await preflight.discoverCorpusProgram({ PATH: "relative;C:\\Program Files\\Tools", PATHEXT: ".CMD;.EXE" }, "git", "win32", check), win32.join("C:\\Program Files\\Tools", "git.EXE"));
  assert.equal(checked.length, 1);
  checked.length = 0;
  await preflight.discoverCorpusProgram({ PATH: "C:\\Tools" }, "git", "win32", check);
  assert.deepEqual(checked, ["C:\\Tools\\git.COM", "C:\\Tools\\git.EXE"]);
  await assert.rejects(preflight.discoverCorpusProgram({ PATH: "C:\\Tools", PATHEXT: ".BAT;.CMD" }, "git", "win32", check), /CORPUS_TOOL_UNAVAILABLE/u);
  assert.equal(await preflight.discoverCorpusProgram({ PATH: "/tools" }, "git", "darwin", () => Promise.resolve()), join("/tools", "git"));
});

void test("Windows SSH discovery pins System32 even with MSYS first and refuses missing pins", options, async () => {
  const systemRoot = "C:\\Windows"; const msys = "C:\\Program Files\\Git\\usr\\bin";
  const environment = { SystemRoot: systemRoot, PATH: `${msys};${systemRoot}\\System32\\OpenSSH`, PATHEXT: ".EXE" };
  const checked: string[] = [];
  const check = (path: string) => { checked.push(path); return Promise.resolve(); };
  assert.equal(await preflight.discoverCorpusProgram(environment, "ssh", "win32", check), win32.join(systemRoot, "System32", "OpenSSH", "ssh.exe"));
  assert.deepEqual(checked, [win32.join(systemRoot, "System32", "OpenSSH", "ssh.exe")]);
  assert.equal(await preflight.discoverCorpusProgram(environment, "ssh-keygen", "win32", check), win32.join(systemRoot, "System32", "OpenSSH", "ssh-keygen.exe"));
  for (const SystemRoot of [undefined, "relative"]) await assert.rejects(preflight.discoverCorpusProgram({ ...environment, SystemRoot }, "ssh", "win32", check), /CORPUS_TOOL_UNAVAILABLE: ssh pin/u);
  await assert.rejects(preflight.discoverCorpusProgram(environment, "ssh", "win32", () => Promise.reject(new Error("absent"))), /CORPUS_TOOL_UNAVAILABLE: ssh pin/u);
  await assert.rejects(preflight.discoverCorpusProgram(environment, "ssh-keygen", "win32", () => Promise.reject(new Error("absent"))), /CORPUS_TOOL_UNAVAILABLE: ssh pin/u);
});

void test("a corpus move runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-move-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "note.md"), "moved\n");
  await withEmptyPath(context);
  await moveWindowsCorpus(source, join(root, "destination"));
  assert.equal(readFileSync(join(root, "destination", "note.md"), "utf8"), "moved\n");
});

void test("a corpus move without a Windows system directory is reported unconfirmed, the same as any other failed start", { skip: process.platform !== "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-move-"));
  const systemRoot = process.env.SystemRoot;
  context.after(async () => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    await rm(root, { recursive: true, force: true });
  });
  const source = join(root, "source");
  await mkdir(source);
  delete process.env.SystemRoot;
  await assert.rejects(moveWindowsCorpus(source, join(root, "destination")), /CORPUS_MOVE_UNCONFIRMED/u);
});
