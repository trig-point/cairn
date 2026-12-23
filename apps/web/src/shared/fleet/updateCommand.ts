/** The commands the fleet rail copies to bring a machine to the host's Cairn build. */

import type { MachineFeed } from "./model.ts";

declare const __CAIRN_BOOTSTRAP_URL__: string | undefined;

/** The host's installer bundle, with `{build}` for its commit; empty outside the app build. */
const BOOTSTRAP_URL = typeof __CAIRN_BOOTSTRAP_URL__ === "undefined" ? "" : __CAIRN_BOOTSTRAP_URL__;

/** The part of a feed the decision reads; a feed with no state reads as not live. */
type UpdateFeed = Readonly<{
  [Key in "machine" | "since" | "isHost" | "feed" | "unavailable" | "versionMismatch" | "harness"]?: MachineFeed[Key] | undefined;
}>;

export interface UpdateCommands {
  readonly macos: string;
  readonly windows: string;
}

/** A refused connector sends no comparable report, so its protocol number says whether it is the older side. */
function isBehind(feed: UpdateFeed): boolean {
  if (feed.unavailable === "version-mismatch") {
    const mismatch = feed.versionMismatch;
    return mismatch !== undefined && mismatch.connector.protocolVersion < mismatch.plane.protocolVersion;
  }
  return feed.feed === "live" && feed.harness?.drift.cairn.state === "behind";
}

function commandsFor(url: string): UpdateCommands {
  const folder = url.slice(url.lastIndexOf("/") + 1).replace(/\.tar\.gz$/u, "");
  return {
    macos: `dir=$(mktemp -d "$HOME/cairn-XXXXXX") && cd "$dir" && `
      + `{ curl -fsSL -o cairn.tar.gz '${url}' && tar -xzf cairn.tar.gz && cd ${folder} || { echo 'Cairn download or unpack failed.' >&2; false; }; } && `
      + "sh install.sh",
    // One script block, so that a failed step also stops the lines after it in a pasted command.
    windows: "& { $ErrorActionPreference = 'Stop'; "
      + "$dir = Join-Path $env:USERPROFILE ('cairn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)); "
      + "New-Item -ItemType Directory -Path $dir | Out-Null; Set-Location -LiteralPath $dir; "
      + `curl.exe -fsSL -o cairn.tar.gz '${url}'; if ($LASTEXITCODE -ne 0) { throw 'Cairn download failed.' }; `
      + "tar.exe -xzf cairn.tar.gz; if ($LASTEXITCODE -ne 0) { throw 'Cairn unpack failed.' }; "
      + `Set-Location -LiteralPath ${folder}; powershell -ExecutionPolicy Bypass -File .\\install.ps1 }`,
  };
}

/** Null unless the machine's Cairn is behind a host whose exact build is known. */
export function updateCommands(
  feed: UpdateFeed,
  hostFeed: UpdateFeed | undefined,
  bootstrapUrl: string = BOOTSTRAP_URL,
): UpdateCommands | null {
  const release = hostFeed?.harness?.freshness === "current" ? hostFeed.harness.report?.cairn : undefined;
  if (bootstrapUrl === "" || feed.isHost === true || !isBehind(feed) || release?.status !== "read") return null;
  const { build } = release.value;
  return /^[0-9a-f]{40}$/u.test(build) ? commandsFor(bootstrapUrl.replaceAll("{build}", build)) : null;
}
