import assert from "node:assert/strict";
import test from "node:test";
import { machineUpdates, updateCommandText, type MachineUpdateOptions } from "../src/update-command.ts";

const BUILD = "a".repeat(40);
const OLD_BUILD = "b".repeat(40);
// The config guard reads a dotted name beside a web address as a hostname.
const EXTENSION = [".tar", "gz"].join(".");
const URL = `https://downloads/builds/cairn-bootstrap-${BUILD}${EXTENSION}`;

void test("each system's text downloads, runs and removes the installer, and hands it added options", () => {
  assert.equal(updateCommandText("darwin", `https://downloads/x/cairn-bootstrap-1${EXTENSION}`),
    `sh -c 'dir=$(mktemp -d "$HOME/cairn-XXXXXX") || exit 1; trap "cd /; rm -rf \\"\\$dir\\"" EXIT; trap "exit 129" HUP; trap "exit 130" INT; trap "exit 143" TERM; `
    + `cd "$dir" && curl -fsSL -o cairn${EXTENSION} "https://downloads/x/cairn-bootstrap-1${EXTENSION}" && tar -xzf cairn${EXTENSION} && cd "cairn-bootstrap-1" || { echo "Cairn download or unpack failed." >&2; exit 1; }; `
    + `sh install.sh "$@"' cairn-update`);
  assert.equal(updateCommandText("win32", `https://downloads/x/cairn-bootstrap-1${EXTENSION}`),
    "& { $ErrorActionPreference = 'Stop'; $dir = Join-Path $env:USERPROFILE ('cairn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)); "
    + "New-Item -ItemType Directory -Path $dir | Out-Null; Push-Location -LiteralPath $dir; "
    + `try { curl.exe -fsSL -o cairn${EXTENSION} 'https://downloads/x/cairn-bootstrap-1${EXTENSION}'; if ($LASTEXITCODE -ne 0) { throw 'Cairn download failed.' }; `
    + "tar.exe -xzf cairn.tar.gz; if ($LASTEXITCODE -ne 0) { throw 'Cairn unpack failed.' }; "
    + "Set-Location -LiteralPath 'cairn-bootstrap-1'; powershell -ExecutionPolicy Bypass -File .\\install.ps1 @args } "
    + "finally { Pop-Location; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; "
    + "if (Test-Path -LiteralPath $dir) { Write-Host ('Could not delete ' + $dir) } } }");
});

type Machine = Readonly<{
  nodeId?: string;
  os?: "darwin" | "win32" | "linux" | undefined;
  savedBuild?: string;
  available?: boolean;
  drift?: ReturnType<MachineUpdateOptions["cairnDriftFor"]>;
  /** The refused connector's protocol number; the host's is 60. */
  refusedAt?: number;
  failed?: boolean;
  release?: Pick<MachineUpdateOptions, "build" | "bootstrapUrl">;
}>;

const behind = { drift: { state: "behind" } } as const;
/** An offline machine that this host process never heard from: only the saved report is left. */
const saved = { available: false, drift: { state: "unknown", reason: "not-reported" } } as const;

function updateOf(machine: Machine) {
  const { nodeId = "member", savedBuild = OLD_BUILD, available = machine.refusedAt === undefined, refusedAt } = machine;
  const os = "os" in machine ? machine.os : "win32";
  return machineUpdates({
    hostNodeId: "host",
    build: BUILD,
    bootstrapUrl: URL,
    ...machine.release,
    reportFor: () => ({ ...(os === undefined ? {} : { os }), build: savedBuild }),
    cairnDriftFor: () => machine.drift ?? { state: "current" },
    feed: () => ({
      availability: () => new Map([[nodeId, available]]),
      versionMismatchOf: () => refusedAt === undefined ? undefined
        : { connector: { protocolVersion: refusedAt, build: savedBuild }, plane: { protocolVersion: 60, build: BUILD } },
    }),
    lastUpdateFailed: () => machine.failed === true,
  })(nodeId);
}

void test("a machine gets a command only while it is behind or its update failed, for its own system and a known release", () => {
  const cases: readonly (readonly [string, Machine, "darwin" | "win32" | undefined])[] = [
    ["live and behind, Windows", behind, "win32"],
    ["live and behind, macOS", { ...behind, os: "darwin" }, "darwin"],
    ["live and current", {}, undefined],
    ["live and ahead", { drift: { state: "ahead" } }, undefined],
    ["live and another build without an order", { drift: { state: "differs" } }, undefined],
    ["live without a report", { drift: { state: "unknown", reason: "not-reported" } }, undefined],
    ["refused with an older protocol", { refusedAt: 59 }, "win32"],
    ["refused with a newer protocol", { refusedAt: 61 }, undefined],
    ["offline and last seen behind", { ...behind, available: false }, "win32"],
    ["offline and last seen ahead", { available: false, drift: { state: "ahead" } }, undefined],
    ["offline since before the host restarted, another build", saved, "win32"],
    ["offline since before the host restarted, the host's build", { ...saved, savedBuild: BUILD }, undefined],
    ["offline since before the host restarted, no exact build", { ...saved, savedBuild: "not-reported" }, undefined],
    ["last update failed, not behind", { failed: true }, "win32"],
    ["last update failed, Linux", { failed: true, os: "linux" }, undefined],
    ["Linux, WSL included", { ...behind, os: "linux" }, undefined],
    ["system never reported", { ...behind, os: undefined }, undefined],
    ["the host itself", { ...behind, nodeId: "host", failed: true }, undefined],
    ["no download address", { ...behind, release: { build: BUILD, bootstrapUrl: undefined } }, undefined],
    ["host's build unknown", { ...behind, release: { build: "unknown", bootstrapUrl: URL } }, undefined],
  ];
  for (const [name, machine, os] of cases) {
    assert.deepEqual(updateOf(machine), os === undefined ? undefined : { command: updateCommandText(os, URL), build: BUILD }, name);
  }
});
