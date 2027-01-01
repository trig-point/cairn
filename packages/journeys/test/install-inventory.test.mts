#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import { cairnKeyPaths, cairnProcesses, changedOwnedFiles, keychainInventory, launchdInventory, macRunning, plantOwnedFiles, scheduledTaskInventory, unnamedKeys, WINDOWS_RUNNING_SOURCE, windowsRunning } from "../support/install-inventory.mts";

void test("nothing-running names a Cairn task, service and process and passes the harness's own processes", async () => {
  const listing = (tasks: unknown[], processes: unknown[], services = ["Spooler"]) => JSON.stringify({ tasks, services, processes });
  const cairnTool = { pid: 40, ppid: 4, command: "D:\\Profiles\\replica\\AppData\\Local\\Cairn\\tools\\herdr.exe" }, cleaner = { pid: 41, ppid: 4, command: "C:\\Windows\\System32\\cmd.exe /d /c cairn-uninstall-1234.cmd" };
  assert.deepEqual(await windowsRunning(listing([{ path: "\\", name: "cairn-connector" }, { path: "\\", name: "unrelated" }], [{ pid: 4, ppid: 0, command: "System" }, cairnTool, cleaner], ["Spooler", "CairnRelay"]), "D:\\Profiles\\replica\\AppData\\Local", [9]),
    ["Cairn task still registered: \\cairn-connector", "Cairn Windows service still present: CairnRelay", `Cairn process still running: 40 ${cairnTool.command}`, `Cairn process still running: 41 ${cleaner.command}`]);
  assert.deepEqual(await windowsRunning(listing([{ path: "\\", name: "unrelated" }], [{ pid: 9, ppid: 4, command: "node.exe stand-in" }, { ...cairnTool, ppid: 9 }]), "D:\\Profiles\\replica\\AppData\\Local\\", [9]), []);
  for (const [path, name, counts] of [
    ["\\", "cairn-connector", true], ["\\", "cairn-guest-runner-2", true], ["\\", "cairn-guest", true],
    ["\\other\\", "cairn-guest-runner", true], ["\\", "cairn-guest-runner", false], ["\\", "CAIRN-GUEST-RUNNER", false],
  ] as const) {
    const tasks = [{ path, name }], expected = counts ? [`${path}${name}`] : [];
    assert.deepEqual([scheduledTaskInventory(JSON.stringify(tasks)), await windowsRunning(listing(tasks, [{ pid: 4, ppid: 0, command: "System" }]), "C:\\Local")],
      [expected, expected.map(task => `Cairn task still registered: ${task}`)]);
  }
  for (const output of ["", "null", "{}", '{"tasks":[{"name":"cairn"}],"services":[],"processes":[{"pid":1,"ppid":0,"command":"x"}]}', '{"tasks":[],"services":[],"processes":[]}']) await assert.rejects(() => windowsRunning(output, "C:\\Local"));
  const mac = (services: string, processes: string) => (program: string) => Promise.resolve(program.endsWith("launchctl") ? `PID\tStatus\tLabel\n-\t0\tcom.apple.example\n${services}` : processes);
  assert.deepEqual(await macRunning("/srv/replica", mac("-\t0\tcairn.herdr\n", "  1 0 /sbin/launchd\n  7 1 /srv/replica/.local/share/cairn/tools/herdr-0.9.1/herdr server\n")),
    ["Cairn service still loaded: cairn.herdr", "Cairn process still running: 7 /srv/replica/.local/share/cairn/tools/herdr-0.9.1/herdr server"]);
  assert.deepEqual(cairnProcesses([{ pid: 7, ppid: 3, command: "/srv/replica/.local/bin/cairn status" }, { pid: 3, ppid: 1, command: "node install-macos.mts verify" }], ["/srv/replica/.local/bin/cairn"], [3]), []);
});

void test("Windows leftovers report the neutral WSL task unless its kept folder is valid", async context => {
  const home = await mkdtemp(join(tmpdir(), "kept-gateways-inventory-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const name = "kept-model-gateways-wsl", folder = join(home, ".kept-model-gateways");
  const manifestPath = join(folder, "kept.json"), launcherName = `${name}.ps1`;
  const launcherPath = win32.join(folder, launcherName);
  const hostName = `cairn-task-host-${"a".repeat(64)}.exe`;
  const command = win32.join(folder, hostName), args = `"${launcherPath}"`;
  const action = { command, arguments: args };
  const check = (actions: unknown = [action], profile = home) => windowsRunning(JSON.stringify({
    tasks: [{ path: "\\", name, actions }],
    services: [], processes: [{ pid: 4, ppid: 0, command: "System" }],
  }), join(home, "Local"), undefined, profile);
  const leftover = [`Gateway WSL task has no valid kept folder: \\${name}`];
  assert.deepEqual(await check(), leftover);
  await mkdir(folder);
  await writeFile(manifestPath, "not JSON");
  assert.deepEqual(await check(), leftover);
  const ca = "test CA", launcher = "test launcher";
  const field = (key: string, value: string) => `Task/Actions/Exec/${key}=${Buffer.from(value).toString("base64")}`;
  const manifest = { version: 1, containers: [], volumes: [], receiptImages: [], kinds: [],
    files: [{ name: "teamclaude-ca.pem", sha256: createHash("sha256").update(ca).digest("hex") }],
    wslHolder: { name, distribution: "Ubuntu", socket: "unix:///run/synthetic-docker-socket", definitions: [
      { path: `windows-task:\\${name}`, text: [field("Command", command), field("Arguments", args)].join("\n") },
      { path: launcherPath, text: launcher },
    ] } };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(folder, launcherName), `\uFEFF${launcher}`);
  await writeFile(join(folder, "remove.txt"), "task removal");
  assert.deepEqual(await check(), leftover);
  await writeFile(join(folder, "teamclaude-ca.pem"), ca);
  assert.deepEqual(await check(), leftover);
  await writeFile(join(folder, hostName), "task host");
  assert.deepEqual(await check(), []);
  assert.deepEqual(await check(action), []);
  assert.deepEqual(await check([action, action]), leftover);
  assert.deepEqual(await check("System.Collections.Hashtable"), leftover);
  assert.deepEqual(await check([{ ...action, command: "another task host" }]), leftover);
  assert.deepEqual(await check([action], manifestPath), leftover);
  await writeFile(join(folder, launcherName), "changed launcher");
  assert.deepEqual(await check(), leftover);
});

void test("Windows PowerShell inventory preserves the nested task action fields", (context) => {
  assert.match(WINDOWS_RUNNING_SOURCE, /\bConvertTo-Json -Depth 6\b/u);
  if (process.platform !== "win32") { context.skip("Windows PowerShell 5.1 required for serialization"); return; }
  const fixture = `function Get-ScheduledTask { @{TaskPath='\\';TaskName='kept-model-gateways-wsl';Actions=@(@{Execute='test-host.exe';Arguments='test launcher'})} }
function Get-Service { @{Name='Spooler'} }
function Get-CimInstance { param($ClassName) @{ProcessId=4;ParentProcessId=0;ExecutablePath='System';CommandLine=''} }`;
  const stdout = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${fixture}\n${WINDOWS_RUNNING_SOURCE}`], {
    encoding: "utf8", windowsHide: true,
  });
  const inventory = JSON.parse(stdout) as { tasks: { actions?: unknown }[] };
  const actions = inventory.tasks[0]?.actions;
  assert.deepEqual(Array.isArray(actions) ? actions : [actions], [{ command: "test-host.exe", arguments: "test launcher" }]);
});

void test("keys-removed names a key Cairn made that uninstall neither removed nor named", () => {
  const corpus = "/srv/replica/run/state/cairn/keys/cairn-node-corpus", producer = "/srv/replica/.config/aidb-corpus/id_ed25519";
  assert.deepEqual(unnamedKeys([corpus, producer, "herdr local code signing"], [], `Cairn uninstall completed.\nKept ${producer}.pub: a reinstall needs it.\nKept /srv/replica/Xconfig/aidb-corpus/id_ed25519: decoy.\nKept /srv/other${corpus}: decoy.\nKept the keychain identity other-herdr local code signing (A).\nKept the keychain identity herdr local code signing backup (B).`), [corpus, producer, "herdr local code signing"].map(item => `Cairn key left and not named: ${item}`));
  assert.deepEqual(unnamedKeys([corpus, producer, "herdr local code signing"], [producer], `Kept ${corpus.toUpperCase()}: a reinstall needs it to adopt /srv/replica/run/authoring.\nKept the keychain identity herdr local code signing (ABC). Remove it with: security delete-identity -Z ABC`), []);
});

void test("owned-files-unchanged names a changed or missing planted file and passes a Cairn leftover", async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-planted-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, ".zprofile");
  await writeFile(profile, "export EDITOR=vim\nexport PAGER=less\n");
  const planted = await plantOwnedFiles(home, "123-1", profile);
  await appendFile(profile, "\nexport PATH='/srv/replica/.local/bin':\"$PATH\"\n");
  await mkdir(join(home, ".local/state/cairn/logs"), { recursive: true }); await writeFile(join(home, ".local/state/cairn/logs/connector.log"), "left behind");
  assert.deepEqual(await changedOwnedFiles(planted), []);
  await writeFile(join(home, ".ssh/install-check-123-1"), "changed");
  await rm(join(home, "install-check-corpus-123-1/_inbox/draft.md"));
  await writeFile(profile, "export EDITOR=vim\n# install check 123-1: uninstall must keep this line\n");
  assert.deepEqual(await changedOwnedFiles(planted), [`Planted file changed: ${join(home, ".ssh/install-check-123-1")}`,
    `Planted file missing: ${join(home, "install-check-corpus-123-1/_inbox/draft.md")}`, `Profile line 2 missing or changed: ${profile}`]);
});

void test("a leftover under a later name is found and named, and a name inside a longer word is not", async () => {
  for (const later of ["tidewaiter", "harborwall"]) {
    const Later = `${later[0]!.toUpperCase()}${later.slice(1)}`;
    const listing = (task: string, service: string, command: string) => JSON.stringify({ tasks: [{ path: "\\", name: task }], services: [service], processes: [{ pid: 40, ppid: 4, command }] });
    const tool = `C:\\Local\\${Later}\\tools\\herdr.exe`, cleaner = `cmd.exe /d /c ${later}-uninstall-1234.cmd`;
    assert.deepEqual(await windowsRunning(listing(`${later}-connector`, `${Later}Relay`, tool), "C:\\Local", [9]),
      [`${Later} task still registered: \\${later}-connector`, `${Later} Windows service still present: ${Later}Relay`, `${Later} process still running: 40 ${tool}`]);
    assert.deepEqual(await windowsRunning(listing("unrelated", "Spooler", cleaner), "C:\\Local", [9]), [`${Later} process still running: 40 ${cleaner}`]);
    for (const name of ["cairn", later]) assert.deepEqual(await windowsRunning(listing(`my${name}er`, `my${name}er`, `C:\\Local\\my${name}er\\app.exe`), "C:\\Local", [9]), []);

    for (const name of ["cairn", later]) assert.deepEqual(await windowsRunning(listing("unrelated", "Spooler", `cmd.exe /d /c my${name}-uninstall-1.cmd`), "C:\\Local", [9]), []);

    const mac = (program: string) => Promise.resolve(program.endsWith("launchctl") ? `PID\tStatus\tLabel\n-\t0\t${later}.herdr\n-\t0\tcom.example.my${later}er\n`
      : `  7 1 /srv/replica/.local/share/${later}/tools/herdr server\n  8 1 /srv/replica/.local/bin/${later} status\n  9 1 /srv/replica/.local/bin/${later}d\n  10 1 /srv/replica/.local/bin/cairnfield\n`);
    assert.deepEqual(await macRunning("/srv/replica", mac), [`${Later} service still loaded: ${later}.herdr`,
      `${Later} process still running: 7 /srv/replica/.local/share/${later}/tools/herdr server`, `${Later} process still running: 8 /srv/replica/.local/bin/${later} status`]);

    const record = (service: string) => `keychain: "synthetic.keychain-db"\nversion: 512\nclass: "genp"\nattributes:\n    "svce"<blob>="${service}"\n`;
    assert.match(keychainInventory(record(`${later}-test`))[0]!, new RegExp(`^${later}-test:`, "u"));
    assert.deepEqual([`my${later}er`, "Cairngorm", "mycairn", `my${later}`].flatMap(service => keychainInventory(record(service))), []);
    assert.match(keychainInventory(record(`Aidb${Later}`))[0]!, new RegExp(`^Aidb${Later}:`, "u"));
    for (const user of ["cairn", later]) assert.deepEqual(keychainInventory(record("other-service").replace("synthetic.keychain-db", `/Users/${user}/Library/Keychains/login.keychain-db`)), []);

    const key = cairnKeyPaths("/state", "/home", "node").find(path => path.endsWith(`${later}-node-corpus`));
    assert.equal(key, join("/state", later, "keys", `${later}-node-corpus`));
    assert.deepEqual(unnamedKeys([key], [], ""), [`${Later} key left and not named: ${key}`]);
    const namesake = cairnKeyPaths("/state", "/home", `${later}-01`)[0]!;
    assert.deepEqual(unnamedKeys([namesake], [], ""), [`Cairn key left and not named: ${namesake}`]);
  }
});

void test("native inventories reject malformed output and retain Cairn records", () => {
  // Format-derived: launchctl list names the PID, Status and Label columns.
  assert.deepEqual(launchdInventory("PID\tStatus\tLabel\n-\t0\tcairn.connector\n123\t0\tcom.apple.example\n"), ["cairn.connector"]);
  assert.throws(() => launchdInventory("PID\tStatus\tLabel\n"), /Unreadable launchctl inventory/u);
  const previous = { GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY, RUNNER_NAME: process.env.RUNNER_NAME };
  Object.assign(process.env, { GITHUB_REPOSITORY: "example/cairn", RUNNER_NAME: "test-replica" });
  try { assert.deepEqual(launchdInventory("PID\tStatus\tLabel\n-\t0\tactions.runner.example-cairn.test-replica\n-\t0\tcairn.connector\n"), ["cairn.connector"]); }
  finally { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
  assert.deepEqual(scheduledTaskInventory("[]"), []);
  for (const output of ["", "null", "{}", '[{"name":"cairn"}]', '[{"path":"relative","name":"cairn"}]']) assert.throws(() => scheduledTaskInventory(output));
  for (const output of ["", "unavailable", "PID\tStatus\tLabel\nnot a job"]) assert.throws(() => launchdInventory(output));
  // Format-derived: security attribute blocks name svce and acct without secret data.
  const record = 'keychain: "synthetic.keychain-db"\nversion: 512\nclass: "genp"\nattributes:\n    "svce"<blob>="cairn-test"\n    "acct"<blob>="replica"\n';
  assert.match(keychainInventory(record)[0]!, /^cairn-test:[a-f0-9]{64}$/u);
  assert.deepEqual(keychainInventory(record.replace("cairn-test", "other-service")), []);
  for (const output of ["", " \n"]) assert.throws(() => keychainInventory(output), /Unreadable keychain inventory/u);
  assert.throws(() => keychainInventory("security: query failed"));
  assert.throws(() => keychainInventory('keychain: "login"\nversion: 512\nclass: "genp"\ncairn\n'));
});

void test("M1 keychain structures retain numeric and encoded labels and unlabeled Cairn records", () => {
  const record = (kind: string, attributes: string) => `keychain: "synthetic.keychain-db"\nversion: 512\nclass: ${kind}\nattributes:\n${attributes}\n`;
  const samples = [
    { label: "cairn-synthetic-key", text: record("0x00000010 ", '    0x00000000 <uint32>=0x00000000\n    0x00000001 <blob>="cairn-synthetic-key"\n    0x00000007 <blob>=<NULL>') },
    { label: "cairn-synthetic-certificate", text: record("0x80001000 ", '    "alis"<blob>=<NULL>\n    "labl"<blob>=0x636169726e2d73796e7468657469632d6365727469666963617465 "cairn-synthetic-certificate"\n    "subj"<blob>=<NULL>') },
    { label: "cairn-synthetic-password", text: record('"genp"', '    0x00000007 <blob>="cairn-synthetic-password"') },
    { label: "cairn-synthetic-server", text: record('"inet"', '    "srvr"<blob>="cairn-synthetic-server"') },
    { label: "class:0x00000010", text: record("0x00000010 ", '    0x00000001 <blob>=<NULL>\n    0x00000006 <blob>="cairn-synthetic-tag"\n    0x00000007 <blob>=<NULL>') },
  ];
  for (const sample of samples) {
    const inventory = keychainInventory(sample.text);
    assert.equal(inventory.length, 1);
    assert.match(inventory[0]!, new RegExp(`^${sample.label.replaceAll(".", "\\.")}:[a-f0-9]{64}$`, "u"));
    assert.notDeepEqual(inventory, keychainInventory(sample.text.replace("512", "513")));
  }
});

