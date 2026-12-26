import type { AgentFeedStatusMessage } from "@cairn/contract";
import type { HarnessStatusField } from "./harness-status.ts";
import type { MachineReport } from "./machine-reports.ts";

/** One machine's update: the command, and the build that same command installs. */
export type MachineUpdate = Readonly<{ command: string; build: string }>;

export type MachineUpdateOptions = Readonly<{
  hostNodeId: string;
  /** The host's own build, and the address its release was stamped with. */
  build: string | undefined;
  bootstrapUrl: string | undefined;
  reportFor: (nodeId: string) => MachineReport | undefined;
  cairnDriftFor: (nodeId: string) => HarnessStatusField["drift"]["cairn"] | undefined;
  feed: () => Readonly<{
    availability: () => ReadonlyMap<string, boolean>;
    versionMismatchOf: (nodeId: string) => AgentFeedStatusMessage["versionMismatch"];
  }> | undefined;
  lastUpdateFailed: (nodeId: string) => boolean;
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
      + `sh install.sh "$@"' cairn-update`;
  }
  // One script block, so that a failed step also stops the lines after it in a pasted command.
  return "& { $ErrorActionPreference = 'Stop'; "
    + "$dir = Join-Path $env:USERPROFILE ('cairn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)); "
    + "New-Item -ItemType Directory -Path $dir | Out-Null; Push-Location -LiteralPath $dir; try { "
    + `curl.exe -fsSL -o cairn.tar.gz '${url}'; if ($LASTEXITCODE -ne 0) { throw 'Cairn download failed.' }; `
    + "tar.exe -xzf cairn.tar.gz; if ($LASTEXITCODE -ne 0) { throw 'Cairn unpack failed.' }; "
    + `Set-Location -LiteralPath '${folder}'; powershell -ExecutionPolicy Bypass -File .\\install.ps1 @args `
    // An error here would replace the installer's result, so a folder still in use is only named.
    + "} finally { Pop-Location; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; "
    + "if (Test-Path -LiteralPath $dir) { Write-Host ('Could not delete ' + $dir) } } }";
}

/** Answers for one machine what brings it to the host's build, or undefined when there is nothing to run on it. */
export function machineUpdates(options: MachineUpdateOptions): (nodeId: string) => MachineUpdate | undefined {
  const { hostNodeId, build, bootstrapUrl } = options;
  const isBehind = (nodeId: string, reported: MachineReport): boolean => {
    const feed = options.feed();
    // A refused connector sends no comparable report, so its protocol number says whether it is the older side.
    const mismatch = feed?.versionMismatchOf(nodeId);
    if (mismatch !== undefined) return mismatch.connector.protocolVersion < mismatch.plane.protocolVersion;
    const drift = options.cairnDriftFor(nodeId);
    if (drift?.state === "behind") return true;
    // After a host restart an offline machine has only its saved build, which cannot say which side is newer.
    return feed?.availability().get(nodeId) === false && drift?.reason === "not-reported"
      && FULL_COMMIT.test(reported.build) && reported.build !== build;
  };
  return (nodeId) => {
    if (nodeId === hostNodeId || bootstrapUrl === undefined || build === undefined || !FULL_COMMIT.test(build)) return undefined;
    const reported = options.reportFor(nodeId);
    if (reported?.os !== "darwin" && reported?.os !== "win32") return undefined;
    if (!options.lastUpdateFailed(nodeId) && !isBehind(nodeId, reported)) return undefined;
    return { command: updateCommandText(reported.os, bootstrapUrl), build };
  };
}
