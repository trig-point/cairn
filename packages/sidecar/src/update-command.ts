import type { AgentFeedStatusMessage } from "@cairn/contract";
import type { BuildProof } from "@cairn/contract/build-proof";
import { CONFIRM_SAVED_ANSWERS_FLAG } from "@cairn/contract/config-values";
import type { HarnessStatusField } from "./harness-status.ts";
import type { MachineReport } from "./machine-reports.ts";

/** One machine's update: the command, and the build that same command installs. */
export type MachineUpdate = Readonly<{ command: string; build: string; needsPassword?: true }>;

/** Why a machine that has an update command cannot be updated from the page now. */
export type UpdateBlock = "mac-password" | "no-terminal" | "updating";

export type MachineUpdateOptions = Readonly<{
  hostNodeId: string;
  /** The host's own build, and the address its release was stamped with. */
  build: string | undefined;
  bootstrapUrl: string | undefined;
  reportFor: (nodeId: string) => MachineReport | undefined;
  cairnDriftFor: (nodeId: string) => HarnessStatusField["drift"]["cairn"] | undefined;
  feed: () => Readonly<{ versionMismatchOf: (nodeId: string) => AgentFeedStatusMessage["versionMismatch"] }> | undefined;
  lastUpdateFailed: (nodeId: string) => boolean;
  /** Whether the check after the last update blamed the build the machine is now on. */
  buildAtFault?: ((nodeId: string) => boolean) | undefined;
}>;

const FULL_COMMIT = /^[a-f0-9]{40}$/u;

/**
 * Downloads and runs the installer in a new folder, then deletes the folder and keeps the installer's exit code.
 * Options written after the command reach the installer.
 */
export function updateCommandText(os: "darwin" | "win32", url: string): string {
  const folder = url.slice(url.lastIndexOf("/") + 1).replace(/\.tar\.gz$/u, "");
  if (os === "darwin") {
    return `sh -c 'dir=$(mktemp -d "$HOME/cairn-XXXXXX") || exit 1; `
      + `trap "cd /; rm -rf \\"\\$dir\\"" EXIT; trap "exit 129" HUP; trap "exit 130" INT; trap "exit 143" TERM; `
      + `cd "$dir" && curl -fsSL -o cairn.tar.gz "${url}" && tar -xzf cairn.tar.gz && cd "${folder}" `
      + `|| { echo "Cairn download or unpack failed." >&2; exit 1; }; `
      + `sh install.sh ${CONFIRM_SAVED_ANSWERS_FLAG} "$@"' cairn-update`;
  }
  // One script block, so that a failed step also stops the lines after it in a pasted command.
  return "& { $ErrorActionPreference = 'Stop'; "
    + "$dir = Join-Path $env:USERPROFILE ('cairn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)); "
    + "Push-Location; try { New-Item -ItemType Directory -Path $dir | Out-Null; Set-Location -LiteralPath $dir; "
    + `curl.exe -fsSL -o cairn.tar.gz '${url}'; if ($LASTEXITCODE -ne 0) { throw 'Cairn download failed.' }; `
    + "tar.exe -xzf cairn.tar.gz; if ($LASTEXITCODE -ne 0) { throw 'Cairn unpack failed.' }; "
    + `Set-Location -LiteralPath '${folder}'; powershell -ExecutionPolicy Bypass -File .\\install.ps1 ${CONFIRM_SAVED_ANSWERS_FLAG} @args `
    // An error here would replace the installer's result, so a folder still in use is only named.
    + "} finally { Pop-Location; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; "
    + "if (Test-Path -LiteralPath $dir) { Write-Host ('Could not delete ' + $dir) } } }";
}

/** Answers for one machine what brings it to the host's build, or undefined when there is nothing to run on it. */
export function updateCommands(options: MachineUpdateOptions): (nodeId: string) => MachineUpdate | undefined {
  const { hostNodeId, build, bootstrapUrl } = options;
  /** An older machine, or one that reads as current while its last update failed before a hello named the host's build. */
  const isOffered = (nodeId: string, reported: string | undefined): boolean => {
    // A refused connector sends no comparable report, so its protocol number says whether it is the older side.
    const mismatch = options.feed()?.versionMismatchOf(nodeId);
    if (mismatch !== undefined) return mismatch.connector.protocolVersion < mismatch.plane.protocolVersion;
    // An unknown order offers nothing: after a host restart, an offline machine's saved build may be the newer one.
    const state = options.cairnDriftFor(nodeId)?.state;
    return state === "behind" || (state === "current" && options.lastUpdateFailed(nodeId)
      && (reported !== build || options.buildAtFault?.(nodeId) === true));
  };
  return (nodeId) => {
    if (nodeId === hostNodeId || bootstrapUrl === undefined || build === undefined || !FULL_COMMIT.test(build)) return undefined;
    const { os, build: reported, updateNeedsPassword } = options.reportFor(nodeId) ?? {};
    if (os !== "darwin" && os !== "win32") return undefined;
    if (!isOffered(nodeId, reported)) return undefined;
    const command = updateCommandText(os, bootstrapUrl);
    // The installer only runs `sudo -n`, so the password has to be given first in the same terminal.
    return os === "darwin" && updateNeedsPassword === true
      ? { command: `sudo -v && ${command}`, build, needsPassword: true } : { command, build };
  };
}

export type HostUpdate = NonNullable<AgentFeedStatusMessage["hostUpdate"]>;

/** What the host's own row says about a proven build. */
export function hostUpdate(proof: BuildProof, host: Readonly<{ hostNodeId: string; build: string | undefined }>, members: Iterable<string>, reportFor: MachineUpdateOptions["reportFor"], nameOf: (nodeId: string) => string): HostUpdate {
  const updateFirst: string[] = [], unchecked: string[] = [];
  // Node and Herdr are not compared: the installer brings its own Node and keeps a managed Herdr.
  for (const nodeId of members) {
    const { connectorProtocol, build } = reportFor(nodeId) ?? {};
    // The host has nothing newer for its own connector or a machine on its build, so neither can go first.
    if (nodeId === host.hostNodeId || (build !== undefined && build === host.build)) continue;
    if (connectorProtocol === undefined) unchecked.push(nameOf(nodeId));
    else if (connectorProtocol < proof.needs.connectorProtocolMin) updateFirst.push(nameOf(nodeId));
  }
  return { build: proof.commit, ...(updateFirst.length === 0 ? {} : { updateFirst }), ...(unchecked.length === 0 ? {} : { unchecked }) };
}
