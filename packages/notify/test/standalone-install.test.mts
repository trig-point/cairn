import assert from "node:assert/strict";
import {  spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {  mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import {
  GUEST_ADDRESSES, POSIX_PROBE, POWERSHELL_PROBE, assembleRelease, checkAddress, configWriterCommand, install, parseSite, quote, siteSettings,
  type CommandResult, type Dependencies, type Site,
} from "../deploy/standalone-install.mts";
import { NOTIFICATION_TEST_HANG_CEILING, sandbox } from "./support.mts";

const lan = (last: number): string => ["10", "9", "8", String(last)].join(".");
const NODE_VERSION = "22.23.4";

function site(changes: Partial<Site> = {}): Site {
  return parseSite({
    proxmox: { sshHost: "proxmox-host", containerId: 311, hostname: "router-test", template: "local:vztmpl/debian-test.tar.zst", storage: "local-lvm",
      bridge: "vmbr0", memoryMiB: 512, diskGiB: 4 },
    network: { address: lan(211), prefixLength: 24, gateway: lan(1), nameserver: lan(53), dhcpPool: { start: lan(100), end: lan(199) } },
    router: { port: 8791, ntfyServerUrl: "https://ntfy.test.invalid", ntfyTopic: "glasses", keywords: [] },
    ntfyToken: { containerId: 310, path: "/root/router.token" },
    cairnHosts: [{ sshHost: "workstation", shell: "powershell" }],
    ...changes,
  });
}

void test("the address must be private, on the gateway's subnet, outside the DHCP pool and held by no other guest", () => {
  checkAddress(site(), [{ id: 310, address: lan(210) }, { id: 311, address: lan(211) }]);
  const refusals: Array<[Site, readonly Readonly<{ id: number; address: string }>[], string]> = [
    [site({ network: { ...site().network, address: lan(150) } }), [], "address-inside-dhcp-pool"],
    [site({ network: { ...site().network, address: lan(100) } }), [], "address-inside-dhcp-pool"],
    [site({ network: { ...site().network, address: lan(199) } }), [], "address-inside-dhcp-pool"],
    [site(), [{ id: 308, address: lan(211) }], "address-held-by-guest-308"],
    [site({ network: { ...site().network, address: ["10", "9", "7", "211"].join(".") } }), [], "address-off-subnet"],
    [site({ network: { ...site().network, address: lan(255) } }), [], "address-off-subnet"],
    [site({ network: { ...site().network, address: lan(1) } }), [], "address-reserved-for-gateway-or-resolver"],
    [site({ network: { ...site().network, address: ["8", "8", "4", "4"].join("."), gateway: ["8", "8", "4", "1"].join("."),
      dhcpPool: { start: ["8", "8", "4", "100"].join("."), end: ["8", "8", "4", "199"].join(".") } } }), [], "address-not-private"],
  ];
  for (const [candidate, guests, reason] of refusals) assert.throws(() => checkAddress(candidate, guests), new RegExp(`^Error: ${reason}$`, "u"));
  assert.throws(() => parseSite({ ...site(), router: { ...site().router, port: 80 } }), /site-invalid: router/u);
});

type Call = Readonly<{ host: string; command: string; input?: Buffer }>;

const statText = (microseconds: number): string => `${Math.floor(microseconds / 1_000_000)}.${String(microseconds % 1_000_000).padStart(6, "0")}`;
const systemdText = (microseconds: number): string => {
  const instant = new Date(Math.floor(microseconds / 1000)).toISOString();
  return `Mon ${instant.slice(0, 10)} ${instant.slice(11, 19)}.${String(microseconds % 1_000_000).padStart(6, "0")} UTC`;
};

/** A Proxmox host that applies the installer's commands to an in-memory container, so a second run sees the first run's work. */
function recordedHost(options: Readonly<{ workstation?: string; unit?: string; listener?: boolean; existing?: string }> = {}) {
  const calls: Call[] = [];
  let containerConfig = options.existing;
  let running = options.existing !== undefined;
  let clock = 1_791_185_000_000_000;
  const tick = (): number => (clock += 1_000_000);
  const container = { nodeVersion: "", releases: [] as string[], current: "", serviceHome: "", stateRootMode: "", configPresent: false,
    unit: options.unit ?? "", journald: "", active: "inactive", enabled: "not-found", configSettings: "", configModifiedAt: 0, serviceStartedAt: 0 };
  let waits = 0;
  const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" });
  const unexpected = (command: string): CommandResult => ({ status: 127, stdout: "", stderr: `unexpected: ${command}` });
  const probe = (): CommandResult => {
    const lines = [["arch", "x86_64"], ["nodeVersion", container.nodeVersion], ...container.releases.map((release) => ["release", release]),
      ["current", container.current], ["serviceHome", container.serviceHome], ["stateRootMode", container.stateRootMode],
      ["configPresent", container.configPresent ? "true" : ""], ["configSettings", Buffer.from(container.configSettings).toString("base64")],
      ["configModified", container.configPresent ? statText(container.configModifiedAt) : ""],
      ["serviceStarted", container.serviceStartedAt === 0 ? "" : systemdText(container.serviceStartedAt)],
      ["unit", Buffer.from(container.unit).toString("base64")],
      ["unitFragment", container.unit === "" ? "" : "/etc/systemd/system/cairn-notify.service"], ["unitLoadState", container.unit === "" ? "not-found" : "loaded"],
      ["journald", Buffer.from(container.journald).toString("base64")], ["active", container.active], ["enabled", container.enabled]];
    return ok(lines.map(([key, value]) => `${key}\t${value}`).join("\n"));
  };
  const create = (command: string): CommandResult => {
    const ip = /ip=([^,]+),/u.exec(command)?.[1];
    containerConfig = `description: ${/--description '([^']*)'/u.exec(command)?.[1] ?? ""}\nnet0: name=eth0,ip=${ip},type=veth\nonboot: 1\nunprivileged: 1\n`;
    return ok();
  };
  // Each container script is recognised by a fragment of its text and applies its effect to the fake container.
  const containerScripts: ReadonlyArray<readonly [string, (command: string, input?: Buffer) => CommandResult]> = [
    ["uname -m", probe],
    [".node-staging", () => { container.nodeVersion = "v22.23.4"; return ok(); }],
    ["releases/.staging-", (command) => { container.releases.push(/staging-([0-9a-z-]+)/u.exec(command)?.[1] ?? ""); return ok(); }],
    ["current.next", (command) => { container.current = `releases/${/releases\/([0-9a-z-]+) /u.exec(command)?.[1] ?? ""}`; return ok(); }],
    ["useradd", () => { container.serviceHome = "/var/lib/cairn-notify"; return ok(); }],
    ["install -d -m 0700", () => { container.stateRootMode = "cairn-notify:cairn-notify:700"; return ok(); }],
    ["cairn-notify.service.next", (_command, input) => { container.unit = input?.toString("utf8") ?? ""; return ok(); }],
    ["journald.conf.d", (_command, input) => { container.journald = input?.toString("utf8") ?? ""; return ok(); }],
    ["systemctl daemon-reload", () => { container.active = "active"; container.enabled = "enabled"; container.serviceStartedAt = tick(); return ok(); }],
    ["journalctl", () => ok('{"decision":"standalone-config-invalid","attempt":0,"status":"failed"}\n')],
  ];
  const proxmoxCommands: ReadonlyArray<readonly [(command: string) => boolean, (command: string, input?: Buffer) => CommandResult]> = [
    [(command) => command === GUEST_ADDRESSES, () => ok(`310\t${lan(210)}\n`)],
    [(command) => command === "pct config 311", () => containerConfig === undefined ? { status: 2, stdout: "", stderr: "does not exist" } : ok(containerConfig)],
    [(command) => command.startsWith("pct create 311"), create],
    [(command) => command === "pct status 311", () => ok(`status: ${running ? "running" : "stopped"}\n`)],
    [(command) => command === "pct start 311", () => { running = true; return ok(); }],
    [(command) => command === "pct exec 311 -- systemctl is-system-running", () => ok("running\n")],
    [(command) => command.startsWith("curl "), () => ok(container.active === "active" && options.listener !== false ? "401" : "000")],
    [(command) => command.startsWith("pct exec 310 -- cat"), (command) => {
      container.configPresent = true;
      container.configSettings = /\{"bindHost"[^']*\}/u.exec(command)?.[0] ?? "";
      container.configModifiedAt = tick();
      return ok();
    }],
    [(command) => command.startsWith("pct exec 311 -- sh -c"),
      (command, input) => containerScripts.find(([fragment]) => command.includes(fragment))?.[1](command, input) ?? unexpected(command)],
  ];
  const answer = (host: string, command: string, input?: Buffer): CommandResult => {
    calls.push({ host, command, ...(input === undefined ? {} : { input }) });
    if (host === "workstation") return ok(options.workstation ?? "#< CLIXML\r\nnotifications=absent\r\n");
    return proxmoxCommands.find(([matches]) => matches(command))?.[1](command, input) ?? unexpected(command);
  };
  const dependencies: Dependencies = {
    run: (host, command, input) => Promise.resolve(answer(host, command, input)),
    release: () => Promise.resolve({ id: "release-two", archive: Buffer.from("release archive") }),
    nodeRuntime: () => Promise.resolve(Buffer.from("node archive")),
    wait: () => { waits += 1; return Promise.resolve(); },
    log: () => undefined,
  };
  /** The operator's hand edit of the config inside the container, which restarts nothing. */
  const editConfig = (topic: string): void => {
    const settings = JSON.parse(container.configSettings) as { ntfy: Record<string, string> };
    container.configSettings = JSON.stringify({ ...settings, ntfy: { ...settings.ntfy, topic } });
    container.configModifiedAt = tick();
  };
  return { calls, dependencies, waits: () => waits, editConfig };
}

const writes = (calls: readonly Call[]): Call[] => calls.filter((call) => /pct create|pct set|\.next|staging|useradd|install -d|daemon-reload|pct exec 310/u.test(call.command));

void test("a first run creates an unprivileged boot-started container and observes the listener; a rerun changes nothing", async () => {
  const host = recordedHost();
  const first = await install(site(), host.dependencies, NODE_VERSION);
  assert.equal(first.listener, 401);
  assert.equal(first.onboot, true);
  const create = host.calls.find((call) => call.command.startsWith("pct create 311"))?.command ?? "";
  for (const flag of ["--unprivileged 1", "--features nesting=1", "--onboot 1", `ip=${lan(211)}/24`, "outside the DHCP pool"]) assert.ok(create.includes(flag), flag);
  assert.ok(host.calls.findIndex((call) => call.host === "workstation") < host.calls.findIndex((call) => call.command.startsWith("pct create")));
  const firstCount = host.calls.length;
  const second = await install(site(), host.dependencies, NODE_VERSION);
  assert.deepEqual(second.steps, []);
  assert.equal(second.restarted, false);
  assert.deepEqual(writes(host.calls.slice(firstCount)), []);
});

void test("a rerun whose site file changes a setting in an existing config refuses before anything is written or restarted", async () => {
  const host = recordedHost();
  await install(site(), host.dependencies, NODE_VERSION);
  const firstCount = host.calls.length;
  const moved = site({ router: { ...site().router, ntfyTopic: "elsewhere" } });
  await assert.rejects(install(moved, host.dependencies, NODE_VERSION), /^Error: config-differs: ntfy.topic$/u);
  assert.deepEqual(writes(host.calls.slice(firstCount)), []);
});

void test("after a hand edit of the config, the rerun restarts the router so it runs the edited file, and the next rerun does not", async () => {
  const host = recordedHost();
  await install(site(), host.dependencies, NODE_VERSION);
  host.editConfig("elsewhere");
  const moved = site({ router: { ...site().router, ntfyTopic: "elsewhere" } });
  const editedCount = host.calls.length;
  const afterEdit = await install(moved, host.dependencies, NODE_VERSION);
  assert.deepEqual(afterEdit.steps, []);
  assert.equal(afterEdit.restarted, true);
  const restart = "systemctl restart cairn-notify.service";
  assert.ok(host.calls.slice(editedCount).some((call) => call.command.includes(restart)));
  const settledCount = host.calls.length;
  const settled = await install(moved, host.dependencies, NODE_VERSION);
  assert.equal(settled.restarted, false);
  assert.deepEqual(writes(host.calls.slice(settledCount)), []);
});

void test("an existing container that is not ours, is privileged or has another address is refused before anything is written", async () => {
  const ours = [`description: cairn-notify standalone router. Static address ${lan(211)}/24, outside the DHCP pool.`,
    `net0: name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:02,ip=${lan(211)}/24,gw=${lan(1)},type=veth`, "onboot: 1", "unprivileged: 1", ""].join("\n");
  const refusals: Array<[string, RegExp]> = [
    [ours.replace("cairn-notify standalone router", "media server"), /^Error: container-not-ours$/u],
    [ours.replace("unprivileged: 1\n", ""), /^Error: container-privileged$/u],
    [ours.replace(`ip=${lan(211)}/24`, `ip=${lan(212)}/24`), /^Error: container-address-differs$/u],
  ];
  for (const [existing, reason] of refusals) {
    const host = recordedHost({ existing });
    await assert.rejects(install(site(), host.dependencies, NODE_VERSION), reason);
    assert.deepEqual(writes(host.calls), []);
    assert.deepEqual(host.calls.filter((call) => /^pct (start|exec 311)/u.test(call.command)), []);
  }
  const adopted = recordedHost({ existing: ours });
  assert.equal((await install(site(), adopted.dependencies, NODE_VERSION)).listener, 401);
  assert.ok(adopted.calls.every((call) => !call.command.startsWith("pct create")));
});

void test("the config writer takes the token from stdin only and renames a 0640 file into a 0750 directory", { skip: process.platform === "win32" ? "the writer runs in the Debian container and needs process.getuid and POSIX modes" : false }, async () => sandbox(async (root) => {
  const path = join(root, "etc", "cairn-notify", "config.json");
  const token = ["tk", randomBytes(16).toString("hex")].join("_");
  const command = configWriterCommand(quote(process.execPath), path, process.getuid!(), siteSettings(site()), String(process.getgid!()));
  const write = (input: string) => spawnSync("sh", ["-c", command], { input, encoding: "utf8", timeout: NOTIFICATION_TEST_HANG_CEILING });
  const short = write("short");
  assert.equal(short.status, 1);
  assert.equal(short.stderr, "ntfy-token-unavailable\n");
  assert.ok(!existsSync(path));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.next`, "left by an interrupted run");
  const written = write(`${token}\n`);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout, "");
  assert.equal(written.stderr, "");
  const config = JSON.parse(await readFile(path, "utf8")) as { ntfy: { token: string; topic: string }; sources: { email: string } };
  assert.equal(config.ntfy.token, token);
  assert.equal(config.ntfy.topic, "glasses");
  assert.match(config.sources.email, /^[0-9a-f]{64}$/u);
  const file = await stat(path);
  assert.equal(file.mode & 0o777, 0o640);
  assert.equal(file.gid, process.getgid!());
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o750);
  assert.ok(!existsSync(`${path}.next`));
}));

const configCases: ReadonlyArray<readonly [string, string | undefined, string | undefined]> = [
  ["no file", undefined, "notifications=absent"],
  ["no notifications block", "{}", "notifications=absent"],
  ["a notifications block", '{"notifications":{}}', "notifications=present"],
  ["malformed", "{", undefined],
  ["empty", "", undefined],
  ["an array", "[]", undefined],
  ["null", "null", undefined],
  ["a string", '"text"', undefined],
  ["a directory", "directory", undefined],
];

/** Runs a probe against each config case; a case without an expected answer must exit non-zero and answer nothing. */
async function probeCases(root: string, run: (configHome: string) => Readonly<{ status: number | null; stdout: string }>): Promise<void> {
  for (const [name, contents, expected] of configCases) {
    const configHome = join(root, name.replaceAll(" ", "-"));
    await mkdir(join(configHome, "cairn"), { recursive: true });
    if (contents === "directory") await mkdir(join(configHome, "cairn", "config.json"));
    else if (contents !== undefined) await writeFile(join(configHome, "cairn", "config.json"), contents);
    const result = run(configHome);
    const answers = result.stdout.split(/\r?\n/u).filter((line) => line.startsWith("notifications="));
    if (expected === undefined) {
      assert.notEqual(result.status, 0, name);
      assert.deepEqual(answers, [], name);
    } else {
      assert.equal(result.status, 0, name);
      assert.deepEqual(answers, [expected], name);
    }
  }
}

void test("the POSIX Cairn host probe answers absent only for a missing file and fails on a config it cannot read as an object", { skip: process.platform === "win32" ? "the POSIX probe runs on macOS and Linux hosts; Windows hosts run the PowerShell probe" : false }, async () => sandbox(async (root) => {
  await probeCases(root, (configHome) => spawnSync("sh", ["-c", POSIX_PROBE], { encoding: "utf8", timeout: NOTIFICATION_TEST_HANG_CEILING,
    env: { ...process.env, XDG_CONFIG_HOME: configHome } }));
  const homeless = spawnSync("sh", ["-c", POSIX_PROBE], { encoding: "utf8", timeout: NOTIFICATION_TEST_HANG_CEILING, env: { PATH: process.env["PATH"] ?? "" } });
  assert.notEqual(homeless.status, 0);
  assert.ok(!homeless.stdout.includes("notifications="));
}));

const powerShell = ["pwsh", "powershell.exe"].find((candidate) => spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { timeout: NOTIFICATION_TEST_HANG_CEILING, windowsHide: true }).status === 0);

void test("the PowerShell Cairn host probe answers absent only for a missing file and fails on a config it cannot read as an object",
  { skip: powerShell === undefined ? "no PowerShell is installed" : false }, async () => sandbox(async (root) => {
    const encoded = Buffer.from(POWERSHELL_PROBE, "utf16le").toString("base64");
    const probe = (env: NodeJS.ProcessEnv) => spawnSync(powerShell!, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: NOTIFICATION_TEST_HANG_CEILING, env, windowsHide: true });
    await probeCases(root, (configHome) => probe({ ...process.env, XDG_CONFIG_HOME: configHome }));
  }));

void test("a Cairn host with a notifications block, or one that cannot answer, stops the install before Proxmox is touched", async () => {
  for (const [answer, reason] of [["notifications=present\r\n", /cairn-host-has-notifications: workstation/u], ["#< CLIXML\r\n", /cairn-host-unverified: workstation/u]] as const) {
    const host = recordedHost({ workstation: answer });
    await assert.rejects(install(site(), host.dependencies, NODE_VERSION), reason);
    assert.deepEqual(host.calls.map((call) => call.host), ["workstation"]);
  }
});

void test("a foreign unit in the container is refused before anything is installed, written or restarted", async () => {
  const host = recordedHost({ unit: "[Unit]\nDescription=someone else\n" });
  await assert.rejects(install(site(), host.dependencies, NODE_VERSION), /^Error: foreign-unit$/u);
  assert.deepEqual(writes(host.calls).map((call) => call.command.split(" ").slice(0, 2).join(" ")), ["pct create"]);
  assert.ok(host.calls.every((call) => call.input === undefined));
});

void test("a listener that never answers fails the install with the router's own startup reason after a bounded wait", async () => {
  const host = recordedHost({ listener: false });
  await assert.rejects(install(site(), host.dependencies, NODE_VERSION), /listener-not-ready: .*standalone-config-invalid/u);
  assert.equal(host.waits(), 30);
});

async function writePackage(directory: string, manifest: Record<string, unknown>, files: Record<string, string>): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest));
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(directory, path, ".."), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
}

void test("the release holds the package's published files and its installed production dependencies, resolved as Node would", async () => sandbox(async (root) => {
  const store = join(root, "node_modules", ".pnpm");
  await writePackage(join(root, "packages", "router"), { name: "router", version: "1.0.0", files: ["dist"], dependencies: { schema: "1" }, devDependencies: { tooling: "1" } },
    { "dist/bin.js": "router", "src/bin.ts": "source", "test/bin.test.mts": "test" });
  await writePackage(join(root, "packages", "schema"), { name: "schema", version: "1.0.0", files: ["dist"], dependencies: { validator: "4" } },
    { "dist/index.js": "schema", "src/index.ts": "source" });
  await writePackage(join(store, "validator@4", "node_modules", "validator"), { name: "validator", version: "4.0.0", files: ["**/*.js"] }, { "index.js": "validator" });
  await mkdir(join(root, "packages", "router", "node_modules"), { recursive: true });
  await mkdir(join(root, "packages", "schema", "node_modules"), { recursive: true });
  await linkDirectory(join(root, "packages", "schema"), join(root, "packages", "router", "node_modules", "schema"));
  await linkDirectory(join(store, "validator@4", "node_modules", "validator"), join(root, "packages", "schema", "node_modules", "validator"));
  const release = join(root, "release");
  assembleRelease(join(root, "packages", "router"), release);
  assert.equal(await readFile(join(release, "dist", "bin.js"), "utf8"), "router");
  assert.equal(await readFile(join(release, "node_modules", "schema", "dist", "index.js"), "utf8"), "schema");
  assert.equal(await readFile(join(release, "node_modules", "validator", "index.js"), "utf8"), "validator");
  for (const absent of ["src", "test", join("node_modules", "schema", "src"), join("node_modules", "tooling")]) assert.ok(!existsSync(join(release, absent)), absent);
  await writePackage(join(root, "packages", "orphan"), { name: "orphan", version: "1.0.0", files: [], dependencies: { missing: "1" } }, {});
  assert.throws(() => assembleRelease(join(root, "packages", "orphan"), join(root, "orphan-release")), /^Error: release-dependency-missing: missing$/u);
}));
