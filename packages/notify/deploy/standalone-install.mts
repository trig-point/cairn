#!/usr/bin/env node
// Installs the standalone notification router into its own unprivileged LXC on a Proxmox host.
// Every site fact (host aliases, container id, addresses, token location) comes from a site file
// kept outside the repository; this program holds only the layout inside the container.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// The source file, not the package: this script builds the packages itself, so their output may not exist yet.
import { CONFIG_DIRECTORY_NAME } from "../../contract/src/cairn-folders.ts";

export const SERVICE_ACCOUNT = "cairn-notify";
export const UNIT_NAME = "cairn-notify.service";
const INSTALL_ROOT = "/opt/cairn-notify";
const STATE_ROOT = "/var/lib/cairn-notify";
const CONFIG_PATH = "/etc/cairn-notify/config.json";
const UNIT_PATH = `/etc/systemd/system/${UNIT_NAME}`;
const JOURNALD_PATH = "/etc/systemd/journald.conf.d/cairn-notify.conf";
const MANAGED_MARKER = "# cairn-notify standalone installer: managed file. A rerun replaces edits.";
const CONTAINER_MARKER = "cairn-notify standalone router";
const READINESS_ATTEMPTS = 30;
const READINESS_INTERVAL_MILLISECONDS = 2_000;

export type Site = Readonly<{
  proxmox: Readonly<{ sshHost: string; containerId: number; hostname: string; template: string; storage: string; bridge: string;
    memoryMiB: number; diskGiB: number }>;
  network: Readonly<{ address: string; prefixLength: number; gateway: string; nameserver: string; dhcpPool: Readonly<{ start: string; end: string }> }>;
  router: Readonly<{ port: number; ntfyServerUrl: string; ntfyTopic: string; keywords: readonly string[] }>;
  ntfyToken: Readonly<{ containerId: number; path: string }>;
  cairnHosts: readonly Readonly<{ sshHost: string; shell: "powershell" | "posix" }>[];
}>;

export type CommandResult = Readonly<{ status: number; stdout: string; stderr: string }>;
export type Release = Readonly<{ id: string; archive: Buffer }>;
export type Dependencies = Readonly<{
  run: (sshHost: string, command: string, input?: Buffer) => Promise<CommandResult>;
  release: () => Promise<Release>;
  nodeRuntime: (version: string) => Promise<Buffer>;
  wait: (milliseconds: number) => Promise<void>;
  log: (line: string) => void;
}>;

export type ContainerState = Readonly<{
  arch: string;
  nodeVersion?: string;
  releases: readonly string[];
  current?: string;
  serviceHome?: string;
  stateRootMode?: string;
  configPresent: boolean;
  configSettings?: string;
  settingsReaderMissing?: boolean;
  /** Microseconds since the epoch. */
  configModifiedAt?: number;
  /** When systemd last started the service's main process, in microseconds since the epoch. */
  serviceStartedAt?: number;
  unit?: string;
  unitFragment: string;
  unitLoadState: string;
  journald?: string;
  active: string;
  enabled: string;
}>;

export type Step = "install-node" | "install-release" | "point-current" | "create-account" | "prepare-state-root"
  | "write-config" | "write-unit" | "write-journald";
export type Plan = Readonly<{ steps: readonly Step[]; restart: boolean }>;
export type Settings = Readonly<{ bindHost: string; port: number; ntfy: Readonly<{ serverUrl: string; topic: string }>; stateDirectory: string;
  keywords: readonly string[] }>;
export type Desired = Readonly<{ nodeVersion: string; releaseId: string; unit: string; journald: string; settings: Settings }>;

export class InstallRefusal extends Error {}

export function parseSite(input: unknown): Site {
  const site = input as Site;
  const require = (condition: boolean, field: string): void => { if (!condition) throw new InstallRefusal(`site-invalid: ${field}`); };
  const text = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  const integer = (value: unknown, minimum: number, maximum: number): boolean =>
    Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
  require(typeof input === "object" && input !== null, "site");
  require(text(site.proxmox?.sshHost) && text(site.proxmox.hostname) && text(site.proxmox.template) && text(site.proxmox.storage)
    && text(site.proxmox.bridge), "proxmox");
  require(integer(site.proxmox.containerId, 100, 999_999_999), "proxmox.containerId");
  require(integer(site.proxmox.memoryMiB, 128, 65_536) && integer(site.proxmox.diskGiB, 1, 1024), "proxmox.memoryMiB or diskGiB");
  for (const field of ["address", "gateway", "nameserver"] as const) require(ipv4Number(site.network?.[field]) !== undefined, `network.${field}`);
  require(integer(site.network.prefixLength, 8, 30), "network.prefixLength");
  const poolStart = ipv4Number(site.network.dhcpPool?.start);
  const poolEnd = ipv4Number(site.network.dhcpPool?.end);
  const gatewayNetwork = subnet(site.network.gateway, site.network.prefixLength).network;
  require(poolStart !== undefined && poolEnd !== undefined && poolStart <= poolEnd
    && subnet(site.network.dhcpPool.start, site.network.prefixLength).network === gatewayNetwork
    && subnet(site.network.dhcpPool.end, site.network.prefixLength).network === gatewayNetwork, "network.dhcpPool");
  require(integer(site.router?.port, 1024, 65_535) && text(site.router.ntfyServerUrl) && text(site.router.ntfyTopic)
    && Array.isArray(site.router.keywords) && site.router.keywords.every(text), "router");
  require(integer(site.ntfyToken?.containerId, 100, 999_999_999) && text(site.ntfyToken.path), "ntfyToken");
  require(Array.isArray(site.cairnHosts) && (site.cairnHosts as Site["cairnHosts"]).every((host) => text(host.sshHost)
    && (host.shell === "powershell" || host.shell === "posix")), "cairnHosts");
  return site;
}

function ipv4Number(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{1,3}(\.\d{1,3}){3}$/u.test(value)) return undefined;
  const octets = value.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return undefined;
  return octets.reduce((total, octet) => total * 256 + octet, 0);
}

function subnet(address: string, prefixLength: number): Readonly<{ network: number; broadcast: number }> {
  const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
  const network = (ipv4Number(address)! & mask) >>> 0;
  return { network, broadcast: (network | (~mask >>> 0)) >>> 0 };
}

function privateIpv4(value: string): boolean {
  const [first, second] = value.split(".").map(Number);
  return first === 10 || (first === 172 && second! >= 16 && second! <= 31) || (first === 192 && second === 168);
}

/** The address is the router's reservation: private, on the gateway's subnet, outside the DHCP pool and held by no other guest. */
export function checkAddress(site: Site, guests: readonly Readonly<{ id: number; address: string }>[]): void {
  const { address, gateway, nameserver, prefixLength, dhcpPool } = site.network;
  const value = ipv4Number(address)!;
  const { network, broadcast } = subnet(gateway, prefixLength);
  if (!privateIpv4(address)) throw new InstallRefusal("address-not-private");
  if (subnet(address, prefixLength).network !== network || value === network || value === broadcast) throw new InstallRefusal("address-off-subnet");
  if (address === gateway || address === nameserver) throw new InstallRefusal("address-reserved-for-gateway-or-resolver");
  if (value >= ipv4Number(dhcpPool.start)! && value <= ipv4Number(dhcpPool.end)!) throw new InstallRefusal("address-inside-dhcp-pool");
  const holder = guests.find((guest) => guest.address === address && guest.id !== site.proxmox.containerId);
  if (holder !== undefined) throw new InstallRefusal(`address-held-by-guest-${holder.id}`);
}

/** The config's non-secret settings, as the site file decides them. */
export function siteSettings(site: Site): Settings {
  return { bindHost: site.network.address, port: site.router.port, ntfy: { serverUrl: site.router.ntfyServerUrl, topic: site.router.ntfyTopic },
    stateDirectory: `${STATE_ROOT}/notifications`, keywords: site.router.keywords };
}

const COMPARED_SETTINGS: readonly string[] = ["bindHost", "port", "ntfy.serverUrl", "ntfy.topic", "stateDirectory", "keywords"];

function settingAt(settings: unknown, path: string): string {
  const value = path.split(".").reduce<unknown>((current, key) =>
    typeof current === "object" && current !== null ? (current as Record<string, unknown>)[key] : undefined, settings);
  return JSON.stringify(value ?? null);
}

/** An existing config is the operator's: a rerun refuses rather than run settings the site file no longer names. */
function refuseDifferingConfig(state: ContainerState, desired: Desired): void {
  if (!state.configPresent) return;
  if (state.settingsReaderMissing === true) throw new InstallRefusal("config-settings-unreadable: no node runtime installed");
  let existing: unknown;
  try { existing = JSON.parse(state.configSettings ?? ""); } catch { throw new InstallRefusal("config-settings-unreadable"); }
  const differing = COMPARED_SETTINGS.filter((path) => settingAt(existing, path) !== settingAt(desired.settings, path));
  if (differing.length > 0) throw new InstallRefusal(`config-differs: ${differing.join(", ")}`);
}

export function standaloneUnit(nodeVersion: string): string {
  return [
    MANAGED_MARKER,
    "[Unit]",
    "Description=Cairn notification router (standalone)",
    "Wants=network-online.target",
    "After=network-online.target",
    // A 30-second delay throttles restarts; no start limit, so repeated failures never leave the router stopped for good.
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=exec",
    `User=${SERVICE_ACCOUNT}`,
    `Group=${SERVICE_ACCOUNT}`,
    `WorkingDirectory=${STATE_ROOT}`,
    `ExecStart=${nodeBinary(nodeVersion)} ${INSTALL_ROOT}/current/dist/bin.js --standalone-config ${CONFIG_PATH} --state-root ${STATE_ROOT}`,
    "Restart=always",
    "RestartSec=30",
    "UMask=0077",
    "NoNewPrivileges=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    `ReadWritePaths=${STATE_ROOT}`,
    "PrivateTmp=yes",
    "LogRateLimitIntervalSec=30s",
    "LogRateLimitBurst=200",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function journaldDropIn(): string {
  return [MANAGED_MARKER, "[Journal]", "SystemMaxUse=64M", "RuntimeMaxUse=16M", ""].join("\n");
}

function nodeBinary(version: string): string {
  return `${INSTALL_ROOT}/node-v${version}-linux-x64/bin/node`;
}

/** Decides every container change from one read of its state; a rerun on an installed container plans nothing. */
export function planContainer(state: ContainerState, desired: Desired): Plan {
  if (state.arch !== "x86_64") throw new InstallRefusal("container-arch-unsupported");
  if (state.serviceHome !== undefined && state.serviceHome !== STATE_ROOT) throw new InstallRefusal("service-account-home-differs");
  const unitDefinedElsewhere = state.unitLoadState !== "not-found" && state.unitFragment !== "" && state.unitFragment !== UNIT_PATH;
  if (unitDefinedElsewhere || (state.unit !== undefined && !state.unit.startsWith(MANAGED_MARKER))) throw new InstallRefusal("foreign-unit");
  if (state.journald !== undefined && !state.journald.startsWith(MANAGED_MARKER)) throw new InstallRefusal("foreign-journald-config");
  refuseDifferingConfig(state, desired);
  const steps: Step[] = [];
  if (state.nodeVersion !== `v${desired.nodeVersion}`) steps.push("install-node");
  if (!state.releases.includes(desired.releaseId)) steps.push("install-release");
  if (state.current !== `releases/${desired.releaseId}`) steps.push("point-current");
  if (state.serviceHome === undefined) steps.push("create-account");
  if (state.stateRootMode !== `${SERVICE_ACCOUNT}:${SERVICE_ACCOUNT}:700`) steps.push("prepare-state-root");
  if (!state.configPresent) steps.push("write-config");
  if (state.unit !== desired.unit) steps.push("write-unit");
  if (state.journald !== desired.journald) steps.push("write-journald");
  const changesService = steps.some((step) => step !== "write-journald");
  const runsCurrentConfig = !state.configPresent || startedAfterConfigChange(state);
  return { steps, restart: changesService || !runsCurrentConfig || state.active !== "active" || state.enabled !== "enabled" };
}

/** The router reads its config once at startup, so only a process started after the file's last change uses it. */
function startedAfterConfigChange(state: ContainerState): boolean {
  return state.configModifiedAt !== undefined && state.serviceStartedAt !== undefined && state.configModifiedAt < state.serviceStartedAt;
}

/** Parses `stat -c %.6Y` output: seconds since the epoch with six decimal places. */
export function statMicroseconds(value: string | undefined): number | undefined {
  const match = /^(\d+)\.(\d{6})$/u.exec(value ?? "");
  return match === null ? undefined : Number(match[1]) * 1_000_000 + Number(match[2]);
}

/** Parses a systemd timestamp printed with `--timestamp=us+utc`, such as "Mon 2026-10-05 07:38:32.825707 UTC". */
export function systemdMicroseconds(value: string | undefined): number | undefined {
  const match = /^[A-Z][a-z]{2} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{6}) UTC$/u.exec(value ?? "");
  if (match === null) return undefined;
  const seconds = Date.parse(`${match[1]}T${match[2]}Z`);
  return Number.isNaN(seconds) ? undefined : seconds * 1000 + Number(match[3]);
}

export function parseContainerState(output: string): ContainerState {
  const values = new Map<string, string[]>();
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const key = line.slice(0, tab);
    values.set(key, [...values.get(key) ?? [], line.slice(tab + 1)]);
  }
  const one = (key: string): string | undefined => values.get(key)?.[0];
  const decoded = (key: string): string | undefined => {
    const value = one(key);
    return value === undefined ? undefined : Buffer.from(value, "base64").toString("utf8");
  };
  const arch = one("arch");
  if (arch === undefined) throw new InstallRefusal("container-state-unreadable");
  return {
    arch, releases: values.get("release") ?? [], configPresent: one("configPresent") === "true",
    unitFragment: one("unitFragment") ?? "", unitLoadState: one("unitLoadState") ?? "", active: one("active") ?? "", enabled: one("enabled") ?? "",
    ...optional("nodeVersion", one("nodeVersion")), ...optional("current", one("current")), ...optional("serviceHome", one("serviceHome")),
    ...optional("stateRootMode", one("stateRootMode")), ...optional("unit", decoded("unit")), ...optional("journald", decoded("journald")),
    ...optional("configSettings", decoded("configSettings")), ...(one("settingsReader") === "none" ? { settingsReaderMissing: true } : {}),
    ...optionalNumber("configModifiedAt", statMicroseconds(one("configModified"))),
    ...optionalNumber("serviceStartedAt", systemdMicroseconds(one("serviceStarted"))),
  };
}

function optionalNumber<Key extends string>(key: Key, value: number | undefined): Partial<Record<Key, number>> {
  return value === undefined ? {} : { [key]: value } as Record<Key, number>;
}

function optional<Key extends string>(key: Key, value: string | undefined): Partial<Record<Key, string>> {
  return value === undefined || value === "" ? {} : { [key]: value } as Record<Key, string>;
}

function stateProbe(nodeVersion: string): string {
  return [
    "set -u",
    "printf 'arch\\t%s\\n' \"$(uname -m)\"",
    `if [ -x ${nodeBinary(nodeVersion)} ]; then printf 'nodeVersion\\t%s\\n' "$(${nodeBinary(nodeVersion)} --version)"; fi`,
    `for release in ${INSTALL_ROOT}/releases/*; do [ -d "$release" ] && printf 'release\\t%s\\n' "\${release##*/}"; done`,
    `if [ -L ${INSTALL_ROOT}/current ]; then printf 'current\\t%s\\n' "$(readlink ${INSTALL_ROOT}/current)"; fi`,
    `printf 'serviceHome\\t%s\\n' "$(getent passwd ${SERVICE_ACCOUNT} | cut -d: -f6)"`,
    `if [ -d ${STATE_ROOT} ]; then printf 'stateRootMode\\t%s\\n' "$(stat -c '%U:%G:%a' ${STATE_ROOT})"; fi`,
    `if [ -e ${CONFIG_PATH} ]; then printf 'configPresent\\ttrue\\n'; printf 'configModified\\t%s\\n' "$(stat -c %.6Y ${CONFIG_PATH})"; fi`,
    `printf 'serviceStarted\\t%s\\n' "$(systemctl show -P ExecMainStartTimestamp --timestamp=us+utc ${UNIT_NAME})"`,
    settingsReaderScript(INSTALL_ROOT, nodeVersion),
    `if [ -e ${CONFIG_PATH} ]; then if [ -n "$reader" ]; then printf 'configSettings\\t%s\\n' "$("$reader" -e ${quote(SETTINGS_READER)} ${CONFIG_PATH})"; else printf 'settingsReader\\tnone\\n'; fi; fi`,
    `if [ -e ${UNIT_PATH} ]; then printf 'unit\\t%s\\n' "$(base64 -w0 < ${UNIT_PATH})"; fi`,
    `printf 'unitFragment\\t%s\\n' "$(systemctl show -P FragmentPath ${UNIT_NAME})"`,
    `printf 'unitLoadState\\t%s\\n' "$(systemctl show -P LoadState ${UNIT_NAME})"`,
    `if [ -e ${JOURNALD_PATH} ]; then printf 'journald\\t%s\\n' "$(base64 -w0 < ${JOURNALD_PATH})"; fi`,
    `printf 'active\\t%s\\n' "$(systemctl is-active ${UNIT_NAME})"`,
    `printf 'enabled\\t%s\\n' "$(systemctl is-enabled ${UNIT_NAME})"`,
    "true",
  ].join("\n");
}

function stepScript(step: Exclude<Step, "write-config">, desired: Desired): string {
  const node = `node-v${desired.nodeVersion}-linux-x64`;
  switch (step) {
    case "install-node": return `set -eu; mkdir -p ${INSTALL_ROOT}; rm -rf ${INSTALL_ROOT}/.node-staging; mkdir ${INSTALL_ROOT}/.node-staging
tar -xz --no-same-owner -C ${INSTALL_ROOT}/.node-staging; rm -rf ${INSTALL_ROOT}/${node}
mv ${INSTALL_ROOT}/.node-staging/${node} ${INSTALL_ROOT}/${node}; rmdir ${INSTALL_ROOT}/.node-staging`;
    case "install-release": return `set -eu; staging=${INSTALL_ROOT}/releases/.staging-${desired.releaseId}; mkdir -p ${INSTALL_ROOT}/releases
rm -rf "$staging"; mkdir "$staging"; tar -xz --no-same-owner -C "$staging"; chmod -R go-w "$staging"
mv "$staging" ${INSTALL_ROOT}/releases/${desired.releaseId}`;
    case "point-current": return `set -eu; ln -sfn releases/${desired.releaseId} ${INSTALL_ROOT}/current.next; mv -T ${INSTALL_ROOT}/current.next ${INSTALL_ROOT}/current`;
    case "create-account": return `set -eu; useradd --system --user-group --home-dir ${STATE_ROOT} --create-home --shell /usr/sbin/nologin ${SERVICE_ACCOUNT}`;
    case "prepare-state-root": return `set -eu; install -d -m 0700 -o ${SERVICE_ACCOUNT} -g ${SERVICE_ACCOUNT} ${STATE_ROOT}`;
    case "write-unit": return `set -eu; cat > ${UNIT_PATH}.next; chmod 0644 ${UNIT_PATH}.next; mv ${UNIT_PATH}.next ${UNIT_PATH}`;
    case "write-journald": return `set -eu; mkdir -p ${dirname(JOURNALD_PATH)}; cat > ${JOURNALD_PATH}.next; chmod 0644 ${JOURNALD_PATH}.next
mv ${JOURNALD_PATH}.next ${JOURNALD_PATH}; systemctl restart systemd-journald`;
  }
}

/**
 * Picks the node that reads the existing config: the desired runtime when installed, else the newest one already there,
 * so a rerun after the engines pin moves still compares settings before installing the new runtime.
 */
export function settingsReaderScript(installRoot: string, nodeVersion: string): string {
  const desired = `${installRoot}/node-v${nodeVersion}-linux-x64/bin/node`;
  return `reader=""; if [ -x ${desired} ]; then reader=${desired}; else reader=$(ls -d ${installRoot}/node-v*-linux-x64/bin/node 2>/dev/null | sort -V | tail -n 1); fi`;
}

// Prints only the non-secret settings, base64 encoded; a file that does not parse prints nothing, so no fragment of it leaks.
const SETTINGS_READER = `try {
  const config = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const { bindHost, port, ntfy, stateDirectory, keywords } = config;
  const settings = { bindHost, port, ntfy: { serverUrl: ntfy?.serverUrl, topic: ntfy?.topic }, stateDirectory, keywords };
  process.stdout.write(Buffer.from(JSON.stringify(settings)).toString("base64"));
} catch {}`;

/** Composes the config inside the container: the token arrives on stdin and the email secret is a generated placeholder; neither is printed. */
export function configWriter(configPath: string, ownerUid: number): string {
  return `const fs = require("node:fs"); const { randomBytes } = require("node:crypto");
const settings = JSON.parse(process.argv[1]); const gid = Number(process.argv[2]);
const token = fs.readFileSync(0, "utf8").trim();
if (Buffer.byteLength(token) < 16) { process.stderr.write("ntfy-token-unavailable\\n"); process.exit(1); }
settings.ntfy.token = token; settings.sources = { email: randomBytes(32).toString("hex") };
fs.mkdirSync(${JSON.stringify(dirname(configPath))}, { recursive: true });
fs.chownSync(${JSON.stringify(dirname(configPath))}, ${ownerUid}, gid); fs.chmodSync(${JSON.stringify(dirname(configPath))}, 0o750);
const staging = ${JSON.stringify(`${configPath}.next`)}; fs.rmSync(staging, { force: true });
fs.writeFileSync(staging, JSON.stringify(settings, null, 2) + "\\n", { mode: 0o640, flag: "wx" });
fs.chmodSync(staging, 0o640); fs.chownSync(staging, ${ownerUid}, gid); fs.renameSync(staging, ${JSON.stringify(configPath)});`;
}

/** The shell command that runs the config writer. The token must arrive on stdin, and `group` is a shell word for the group ID. */
export function configWriterCommand(node: string, configPath: string, ownerUid: number, settings: Settings, group: string): string {
  return [node, "-e", quote(configWriter(configPath, ownerUid)), quote(JSON.stringify(settings)), group].join(" ");
}

export function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function inContainer(containerId: number, script: string): string {
  return `pct exec ${containerId} -- sh -c ${quote(script)}`;
}

async function must(dependencies: Dependencies, sshHost: string, command: string, failure: string, input?: Buffer): Promise<string> {
  const result = await dependencies.run(sshHost, command, input);
  if (result.status !== 0) throw new InstallRefusal(`${failure}: ${result.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return result.stdout;
}

// Both probes answer absent only for a missing file and exit non-zero when the file cannot be read, parsed or used as an object.
export const POWERSHELL_PROBE = `$ErrorActionPreference = "Stop"
try {
  $configHome = $env:XDG_CONFIG_HOME
  if ([string]::IsNullOrEmpty($configHome)) { $configHome = Join-Path $env:USERPROFILE ".config" }
  $path = Join-Path (Join-Path $configHome "${CONFIG_DIRECTORY_NAME}") "config.json"
  if (-not (Test-Path -LiteralPath $path)) { "notifications=absent"; exit 0 }
  $config = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
  if ($config -isnot [System.Management.Automation.PSCustomObject]) { throw "config is not an object" }
  if ($config.PSObject.Properties.Name -contains "notifications") { "notifications=present" } else { "notifications=absent" }
} catch {
  [Console]::Error.WriteLine("cairn-config-unreadable")
  exit 1
}`;

export const POSIX_PROBE = `set -eu
path="\${XDG_CONFIG_HOME:-$HOME/.config}/${CONFIG_DIRECTORY_NAME}/config.json"
if [ ! -e "$path" ]; then echo notifications=absent; exit 0; fi
node -e 'const config = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
if (typeof config !== "object" || config === null || Array.isArray(config)) { console.error("cairn-config-unreadable"); process.exit(1); }
console.log(Object.hasOwn(config, "notifications") ? "notifications=present" : "notifications=absent")' "$path"`;

/** One deployment: refuse while any named Cairn host carries a notifications block, or when a host cannot answer. */
export async function refuseConfiguredCairnHosts(site: Site, dependencies: Dependencies): Promise<void> {
  for (const host of site.cairnHosts) {
    const command = host.shell === "powershell"
      ? `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(POWERSHELL_PROBE, "utf16le").toString("base64")}`
      : `sh -c ${quote(POSIX_PROBE)}`;
    const result = await dependencies.run(host.sshHost, command);
    const answers = result.stdout.split(/\r?\n/u).filter((line) => line.startsWith("notifications="));
    if (result.status !== 0 || answers.length !== 1) throw new InstallRefusal(`cairn-host-unverified: ${host.sshHost}`);
    if (answers[0] !== "notifications=absent") throw new InstallRefusal(`cairn-host-has-notifications: ${host.sshHost}`);
    dependencies.log(`${host.sshHost}: no notifications block`);
  }
}

// Each listing and config read is captured before filtering, so under set -e any failed read fails the whole inventory.
export const GUEST_ADDRESSES = `set -eu
addresses() {
  listing=$($1 list)
  for id in $(printf '%s\\n' "$listing" | awk 'NR>1 {print $1}'); do
    config=$($1 config "$id")
    printf '%s\\n' "$config" | sed -n "$2" | while read -r address; do printf '%s\\t%s\\n' "$id" "$address"; done
  done
}
addresses pct 's/^net[0-9]*:.*[ ,]ip=\\([0-9.]*\\)\\/.*/\\1/p'
addresses qm 's/^ipconfig[0-9]*:.*ip=\\([0-9.]*\\)\\/.*/\\1/p'`;

async function ensureContainer(site: Site, dependencies: Dependencies): Promise<void> {
  const { sshHost, containerId } = site.proxmox;
  const existing = await dependencies.run(sshHost, `pct config ${containerId}`);
  const { address, prefixLength, gateway, nameserver, dhcpPool } = site.network;
  if (existing.status !== 0) {
    const description = `${CONTAINER_MARKER}. Static address ${address}/${prefixLength}, outside the DHCP pool ${dhcpPool.start}-${dhcpPool.end}.`;
    await must(dependencies, sshHost, ["pct create", containerId, quote(site.proxmox.template), "--hostname", quote(site.proxmox.hostname),
      "--unprivileged 1 --features nesting=1 --onboot 1 --cores 1 --swap 256", `--memory ${site.proxmox.memoryMiB}`,
      `--rootfs ${quote(`${site.proxmox.storage}:${site.proxmox.diskGiB}`)}`,
      `--net0 ${quote(`name=eth0,bridge=${site.proxmox.bridge},ip=${address}/${prefixLength},gw=${gateway},type=veth`)}`,
      `--nameserver ${quote(nameserver)}`, `--description ${quote(description)}`].join(" "), "container-create-failed");
    dependencies.log(`created container ${containerId} at ${address}/${prefixLength}`);
  } else {
    const config = existing.stdout;
    if (!config.includes(CONTAINER_MARKER)) throw new InstallRefusal("container-not-ours");
    if (!/^unprivileged: 1$/mu.test(config)) throw new InstallRefusal("container-privileged");
    if (!config.includes(`ip=${address}/${prefixLength},`) && !config.includes(`ip=${address}/${prefixLength}\n`)) {
      throw new InstallRefusal("container-address-differs");
    }
    if (!/^onboot: 1$/mu.test(config)) await must(dependencies, sshHost, `pct set ${containerId} --onboot 1`, "container-onboot-failed");
  }
  const status = await must(dependencies, sshHost, `pct status ${containerId}`, "container-status-unreadable");
  if (!status.includes("running")) await must(dependencies, sshHost, `pct start ${containerId}`, "container-start-failed");
  for (let attempt = 1; attempt <= READINESS_ATTEMPTS; attempt += 1) {
    const boot = await dependencies.run(sshHost, `pct exec ${containerId} -- systemctl is-system-running`);
    if (["running", "degraded"].includes(boot.stdout.trim())) return;
    await dependencies.wait(READINESS_INTERVAL_MILLISECONDS);
  }
  throw new InstallRefusal("container-boot-incomplete");
}

async function readGuestAddresses(site: Site, dependencies: Dependencies): Promise<Array<Readonly<{ id: number; address: string }>>> {
  const output = await must(dependencies, site.proxmox.sshHost, GUEST_ADDRESSES, "guest-inventory-unreadable");
  return output.split("\n").filter(Boolean).map((line) => {
    const [id, address] = line.split("\t");
    return { id: Number(id), address: address ?? "" };
  });
}

async function readContainerState(site: Site, dependencies: Dependencies, nodeVersion: string): Promise<ContainerState> {
  const { sshHost, containerId } = site.proxmox;
  return parseContainerState(await must(dependencies, sshHost, inContainer(containerId, stateProbe(nodeVersion)), "container-state-unreadable"));
}

type Applying = Readonly<{ site: Site; dependencies: Dependencies; desired: Desired; release: Release }>;

async function applyStep(step: Step, { site, dependencies, desired, release }: Applying): Promise<void> {
  const { sshHost, containerId } = site.proxmox;
  if (step === "write-config") {
    const writer = configWriterCommand(nodeBinary(desired.nodeVersion), CONFIG_PATH, 0, desired.settings, `"$(getent group ${SERVICE_ACCOUNT} | cut -d: -f3)"`);
    await must(dependencies, sshHost, `pct exec ${site.ntfyToken.containerId} -- cat ${quote(site.ntfyToken.path)} | ${inContainer(containerId, writer)}`,
      "config-write-failed");
    return;
  }
  const inputs: Partial<Record<Step, () => Promise<Buffer>>> = {
    "install-node": () => dependencies.nodeRuntime(desired.nodeVersion),
    "install-release": () => Promise.resolve(release.archive),
    "write-unit": () => Promise.resolve(Buffer.from(desired.unit)),
    "write-journald": () => Promise.resolve(Buffer.from(desired.journald)),
  };
  await must(dependencies, sshHost, inContainer(containerId, stepScript(step, desired)), `${step}-failed`, await inputs[step]?.());
}

export async function install(site: Site, dependencies: Dependencies, nodeVersion: string): Promise<Record<string, unknown>> {
  const { sshHost, containerId } = site.proxmox;
  await refuseConfiguredCairnHosts(site, dependencies);
  checkAddress(site, await readGuestAddresses(site, dependencies));
  const release = await dependencies.release();
  const desired: Desired = { nodeVersion, releaseId: release.id, unit: standaloneUnit(nodeVersion), journald: journaldDropIn(), settings: siteSettings(site) };
  await ensureContainer(site, dependencies);
  const plan = planContainer(await readContainerState(site, dependencies, nodeVersion), desired);
  dependencies.log(`plan: ${plan.steps.join(", ") || "no changes"}${plan.restart ? ", restart" : ""}`);
  for (const step of plan.steps) {
    await applyStep(step, { site, dependencies, desired, release });
    dependencies.log(`done: ${step}`);
  }
  if (plan.restart) {
    await must(dependencies, sshHost, inContainer(containerId, `set -eu; systemctl daemon-reload; systemctl enable ${UNIT_NAME}; systemctl restart ${UNIT_NAME}`),
      "service-activation-failed");
  }
  const listener = await waitForListener(site, dependencies);
  const final = await readContainerState(site, dependencies, nodeVersion);
  const onboot = /^onboot: 1$/mu.test(await must(dependencies, sshHost, `pct config ${containerId}`, "container-config-unreadable"));
  if (final.active !== "active" || final.enabled !== "enabled" || !onboot) throw new InstallRefusal("service-not-enabled-at-boot");
  return { containerId, address: site.network.address, port: site.router.port, node: final.nodeVersion, release: release.id,
    steps: plan.steps, restarted: plan.restart, listener, active: final.active, enabled: final.enabled, onboot };
}

/** Ready means the listener answers on its LAN address, seen from the Proxmox host; a request without a secret gets 401 and writes nothing. */
async function waitForListener(site: Site, dependencies: Dependencies): Promise<number> {
  const url = `http://${site.network.address}:${site.router.port}/webhooks/email`;
  for (let attempt = 1; attempt <= READINESS_ATTEMPTS; attempt += 1) {
    const result = await dependencies.run(site.proxmox.sshHost, `curl -s -o /dev/null -w '%{http_code}' --max-time 3 -X POST ${quote(url)}`);
    if (result.stdout.trim() === "401") return 401;
    await dependencies.wait(READINESS_INTERVAL_MILLISECONDS);
  }
  const journal = await dependencies.run(site.proxmox.sshHost, inContainer(site.proxmox.containerId, `journalctl -u ${UNIT_NAME} -n 10 --no-pager -o cat`));
  throw new InstallRefusal(`listener-not-ready: ${journal.stdout.trim().split("\n").slice(-3).join(" | ")}`);
}

function sshRun(sshHost: string, command: string, input?: Buffer): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", sshHost, command], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (status) => resolvePromise({ status: status ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
    child.stdin.end(input);
  });
}

function runLocal(command: string, args: readonly string[], cwd: string): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    // macOS tar otherwise adds AppleDouble files and extended attributes that GNU tar in the container warns about.
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (status) => status === 0 ? resolvePromise(Buffer.concat(output)) : reject(new InstallRefusal(`${command} ${args[0] ?? ""} failed`)));
  });
}

/**
 * Copies notify and its production dependency closure into one directory, resolving each dependency the
 * way Node would from the package that names it. Workspace packages contribute only their published files.
 * pnpm deploy is not used: it rewrites the checkout's install state to production-only.
 */
export function assembleRelease(packageRoot: string, directory: string): void {
  const placed = new Map<string, string>();
  const copyPackage = (source: string, target: string): void => {
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as
      { name: string; version: string; files?: string[]; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    const earlier = placed.get(manifest.name);
    if (earlier !== undefined) {
      if (earlier !== manifest.version) throw new InstallRefusal(`release-dependency-conflict: ${manifest.name}`);
      return;
    }
    placed.set(manifest.name, manifest.version);
    mkdirSync(target, { recursive: true });
    if (source.split(sep).includes("node_modules")) {
      // An installed package already holds only its published files.
      cpSync(source, target, { recursive: true, filter: (path) => !relative(source, path).split(sep).includes("node_modules") });
    } else {
      cpSync(join(source, "package.json"), join(target, "package.json"));
      for (const entry of manifest.files ?? []) cpSync(join(source, entry), join(target, entry), { recursive: true });
    }
    const required = Object.keys(manifest.dependencies ?? {});
    for (const dependency of [...required, ...Object.keys(manifest.optionalDependencies ?? {})]) {
      const found = createRequire(join(source, "package.json")).resolve.paths(dependency)
        ?.map((path) => join(path, dependency)).find((path) => existsSync(join(path, "package.json")));
      if (found === undefined && required.includes(dependency)) throw new InstallRefusal(`release-dependency-missing: ${dependency}`);
      if (found !== undefined) copyPackage(realpathSync(found), join(directory, "node_modules", dependency));
    }
  };
  copyPackage(packageRoot, directory);
}

/** Builds notify, assembles the release and names it by the digest of its contents. */
async function buildRelease(repositoryRoot: string): Promise<Release> {
  await runLocal("pnpm", ["turbo", "run", "build", "--filter=@cairn/notify...", "--env-mode=loose"], repositoryRoot);
  const staging = mkdtempSync(join(tmpdir(), "cairn-notify-release-"));
  try {
    const directory = join(staging, "release");
    assembleRelease(join(repositoryRoot, "packages", "notify"), directory);
    const digest = createHash("sha256");
    const walk = (path: string): void => {
      for (const name of readdirSync(path).sort()) {
        const entry = join(path, name);
        if (lstatSync(entry).isDirectory()) walk(entry);
        else digest.update(`${relative(directory, entry)}\0`).update(readFileSync(entry));
      }
    };
    walk(directory);
    const archive = await runLocal("tar", ["--no-mac-metadata", "--no-xattrs", "-czf", "-", "-C", directory, "."], repositoryRoot);
    return { id: digest.digest("hex").slice(0, 16), archive };
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

/** The official linux-x64 build, accepted only when its digest matches the release's published checksum list. */
async function fetchNodeRuntime(version: string): Promise<Buffer> {
  const base = `https://nodejs.org/dist/v${version}`;
  const name = `node-v${version}-linux-x64.tar.gz`;
  const sums = await fetch(`${base}/SHASUMS256.txt`, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!sums.ok) throw new InstallRefusal(`node-checksums-unavailable: ${sums.status}`);
  const expected = (await sums.text()).split("\n").map((line) => line.split(/\s+/u)).find((parts) => parts[1] === name)?.[0];
  if (expected === undefined) throw new InstallRefusal("node-checksum-missing");
  const download = await fetch(`${base}/${name}`, { redirect: "error", signal: AbortSignal.timeout(600_000) });
  if (!download.ok) throw new InstallRefusal(`node-runtime-unavailable: ${download.status}`);
  const archive = Buffer.from(await download.arrayBuffer());
  if (createHash("sha256").update(archive).digest("hex") !== expected) throw new InstallRefusal("node-checksum-mismatch");
  return archive;
}

async function main(): Promise<void> {
  const siteIndex = process.argv.indexOf("--site");
  const sitePath = siteIndex === -1 ? undefined : process.argv[siteIndex + 1];
  if (sitePath === undefined) throw new InstallRefusal("usage: standalone-install.mts --site <site.json>");
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const nodeVersion = (JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { engines?: { node?: string } }).engines?.node;
  if (nodeVersion === undefined || !/^\d+\.\d+\.\d+$/u.test(nodeVersion)) throw new InstallRefusal("node-engine-pin-missing");
  const site = parseSite(JSON.parse(readFileSync(sitePath, "utf8")));
  const report = await install(site, {
    run: sshRun, release: () => buildRelease(repositoryRoot), nodeRuntime: fetchNodeRuntime,
    wait: (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
    log: (line) => process.stderr.write(`${line}\n`),
  }, nodeVersion);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    process.stderr.write(`refused: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
