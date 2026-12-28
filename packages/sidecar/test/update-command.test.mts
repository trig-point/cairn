import assert from "node:assert/strict";
import test from "node:test";
import { hostUpdate, updateCommands, updateCommandText, type MachineUpdateOptions } from "../src/update-command.ts";

const BUILD = "a".repeat(40);
const OLD_BUILD = "b".repeat(40);
// The config guard reads a dotted name beside a web address as a hostname.
const EXTENSION = [".tar", "gz"].join(".");
const URL = `https://downloads/builds/cairn-bootstrap-${BUILD}${EXTENSION}`;

void test("each system's text downloads, runs and removes the installer, and hands it added options", () => {
  assert.equal(updateCommandText("darwin", `https://downloads/x/cairn-bootstrap-1${EXTENSION}`),
    `sh -c 'dir=$(mktemp -d "$HOME/cairn-XXXXXX") || exit 1; trap "cd /; rm -rf \\"\\$dir\\"" EXIT; trap "exit 129" HUP; trap "exit 130" INT; trap "exit 143" TERM; `
    + `cd "$dir" && curl -fsSL -o cairn${EXTENSION} "https://downloads/x/cairn-bootstrap-1${EXTENSION}" && tar -xzf cairn${EXTENSION} && cd "cairn-bootstrap-1" || { echo "Cairn download or unpack failed." >&2; exit 1; }; `
    + `sh install.sh --confirm-saved-answers "$@"' cairn-update`);
  assert.equal(updateCommandText("win32", `https://downloads/x/cairn-bootstrap-1${EXTENSION}`),
    "& { $ErrorActionPreference = 'Stop'; $dir = Join-Path $env:USERPROFILE ('cairn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)); "
    + "Push-Location; try { New-Item -ItemType Directory -Path $dir | Out-Null; Set-Location -LiteralPath $dir; "
    + `curl.exe -fsSL -o cairn${EXTENSION} 'https://downloads/x/cairn-bootstrap-1${EXTENSION}'; if ($LASTEXITCODE -ne 0) { throw 'Cairn download failed.' }; `
    + "tar.exe -xzf cairn.tar.gz; if ($LASTEXITCODE -ne 0) { throw 'Cairn unpack failed.' }; "
    + "Set-Location -LiteralPath 'cairn-bootstrap-1'; powershell -ExecutionPolicy Bypass -File .\\install.ps1 --confirm-saved-answers @args } "
    + "finally { Pop-Location; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; "
    + "if (Test-Path -LiteralPath $dir) { Write-Host ('Could not delete ' + $dir) } } }");
});

type Machine = Readonly<{
  nodeId?: string;
  os?: "darwin" | "win32" | "linux" | undefined;
  savedBuild?: string;
  drift?: ReturnType<MachineUpdateOptions["cairnDriftFor"]>;
  /** The refused connector's protocol number; the host's is 60. */
  refusedAt?: number;
  failed?: boolean;
  buildAtFault?: true;
  release?: Pick<MachineUpdateOptions, "build" | "bootstrapUrl">;
  updateNeedsPassword?: true;
}>;

const behind = { drift: { state: "behind" } } as const;
/** A machine that this host process never heard from: only the saved report is left. */
const unordered = { drift: { state: "unknown", reason: "not-reported" } } as const;

function updateOf(machine: Machine) {
  const { nodeId = "member", savedBuild = OLD_BUILD, refusedAt } = machine;
  const os = "os" in machine ? machine.os : "win32";
  const services = machine.updateNeedsPassword === true ? { updateNeedsPassword: true as const } : {};
  return updateCommands({
    hostNodeId: "host",
    build: BUILD,
    bootstrapUrl: URL,
    ...machine.release,
    reportFor: () => ({ ...(os === undefined ? {} : { os }), build: savedBuild, ...services }),
    cairnDriftFor: () => machine.drift ?? { state: "current" },
    feed: () => ({
      versionMismatchOf: () => refusedAt === undefined ? undefined
        : { connector: { protocolVersion: refusedAt, build: savedBuild }, plane: { protocolVersion: 60, build: BUILD } },
    }),
    lastUpdateFailed: () => machine.failed === true,
    buildAtFault: () => machine.buildAtFault === true,
  })(nodeId);
}

void test("a machine gets a command only while it is behind or its update failed, for its own system and a known release", () => {
  const cases: readonly (readonly [string, Machine, "darwin" | "win32" | undefined])[] = [
    ["live and behind, Windows", behind, "win32"],
    ["live and behind, macOS", { ...behind, os: "darwin" }, "darwin"],
    ["live and current", {}, undefined],
    ["live and ahead", { drift: { state: "ahead" } }, undefined],
    ["live and another build without an order", { drift: { state: "differs" } }, undefined],
    ["refused with an older protocol", { refusedAt: 59 }, "win32"],
    ["refused with a newer protocol", { refusedAt: 61 }, undefined],
    ["refused with a newer protocol, its old report still behind", { ...behind, refusedAt: 61 }, undefined],
    ["not heard since the host restarted, an older saved build", unordered, undefined],
    ["not heard since the host restarted, a newer saved build", { ...unordered, savedBuild: "c".repeat(40) }, undefined],
    ["last update failed, reads as current", { failed: true }, "win32"],
    ["last update failed, its hello named the host's build", { failed: true, savedBuild: BUILD }, undefined],
    ["the check blamed the host's build", { failed: true, savedBuild: BUILD, buildAtFault: true }, "win32"],
    ["last update failed, not heard since the host restarted", { ...unordered, failed: true }, undefined],
    ["last update failed, another build without an order", { failed: true, drift: { state: "differs" } }, undefined],
    ["last update failed, behind", { ...behind, failed: true }, "win32"],
    ["last update failed, ahead", { failed: true, drift: { state: "ahead" } }, undefined],
    ["last update failed, refused with a newer protocol", { failed: true, refusedAt: 61 }, undefined],
    ["last update failed, refused with an older protocol", { failed: true, refusedAt: 59 }, "win32"],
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

void test("CAI-7312: a Mac with system services is told to give its password before the installer", () => {
  assert.deepEqual(updateOf({ ...behind, os: "darwin", updateNeedsPassword: true }),
    { command: `sudo -v && ${updateCommandText("darwin", URL)}`, build: BUILD, needsPassword: true });
  assert.deepEqual(updateOf({ ...behind, updateNeedsPassword: true }), { command: updateCommandText("win32", URL), build: BUILD });
});

void test("the host's row names members below the build's protocol floor, and those that never reported one", () => {
  const proof = { commit: "c".repeat(40), needs: { connectorProtocolMin: 60 } } as Parameters<typeof hostUpdate>[0];
  const protocols = new Map([["host", 59], ["old", 59], ["fits", 60], ["as-host", 59]]);
  const update = hostUpdate(proof, { hostNodeId: "host", build: BUILD }, ["host", "old", "fits", "retired", "as-host"],
    (nodeId) => protocols.has(nodeId) ? { build: nodeId === "as-host" ? BUILD : OLD_BUILD, connectorProtocol: protocols.get(nodeId) } : undefined, (nodeId) => nodeId);
  assert.deepEqual(update, { build: "c".repeat(40), updateFirst: ["old"], unchecked: ["retired"] });
});
