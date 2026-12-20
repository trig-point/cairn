import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { ownershipBefore } from "@cairn/contract/install-receipt";
import { recordInstallWrite } from "./install-receipt-writes.ts";
import { HERDR_DIRECTORY, HERDR_RELEASE, HERDR_VERSION, herdrAsset, SetupToolConflict, type SetupTool, type SetupToolContext } from "./setup-tool-spec.ts";
import { exposeToolDirectory, hasCode, quotePowerShell, runToolPowerShell, runToolProgram, setupSite, toolPaths, toolShellProfile } from "./setup-tool-platform.ts";
import { OutsideCommandFailure, runOutsideCommand, withOutsideCommands } from "./outside-command.ts";

class ToolDownloadRetry extends Error {}

async function downloadBytes(context: SetupToolContext, url: string, sha256?: string): Promise<Buffer> {
  const result = await runOutsideCommand(context, { tool: "download", arguments: [url], kind: "network",
    retry: (cause) => cause instanceof ToolDownloadRetry || cause instanceof TypeError,
    ...(context.downloadDelay === undefined ? {} : { wait: context.downloadDelay }),
  }, async (signal, record) => {
    signal.throwIfAborted();
    const response = await fetch(url, { signal });
    if (!response.ok) {
      record({ exitCode: response.status, stderr: `HTTP ${response.status}` });
      await response.body?.cancel();
      if (response.status === 429 || (response.status >= 500 && response.status <= 599)) throw new ToolDownloadRetry("Tool download temporarily unavailable");
      throw new Error("Tool download refused");
    }
    try {
      if (response.body === null) throw new Error("Tool download failed: response body missing.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 256 * 1024 * 1024) throw new Error("Tool download too large");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length === 0) throw new Error("Tool download empty");
      if (sha256 !== undefined && createHash("sha256").update(bytes).digest("hex") !== sha256) throw new SetupToolConflict("Tool checksum differs");
      record({ exitCode: 0, stderr: "" });
      return bytes;
    } catch (cause) {
      record({ exitCode: null, stderr: cause instanceof SetupToolConflict ? "Tool checksum differs" : "Tool download body failed" });
      throw cause;
    }
  }).catch((error: unknown) => {
    if (error instanceof OutsideCommandFailure && error.cause instanceof SetupToolConflict) throw new SetupToolConflict(`Tool checksum differs. ${error.message}`, { cause: error });
    throw error;
  });
  return result.value;
}

async function download(context: SetupToolContext, url: string, path: string, sha256?: string): Promise<void> {
  const bytes = await downloadBytes(context, url, sha256);
  await writeFile(path, bytes, { flag: "wx", mode: 0o700 });
}

async function inspectToolFolder(context: SetupToolContext, directory: string): Promise<boolean> {
  let metadata;
  try { metadata = await lstat(directory); }
  catch (error) { if (hasCode(error, "ENOENT")) return false; throw error; }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new SetupToolConflict("Tool directory conflicts");
  if (context.platform !== "win32" && (metadata.uid !== process.getuid?.() || (metadata.mode & 0o022) !== 0)) throw new SetupToolConflict("Tool directory is not private to this user");
  return true;
}

async function prepareToolsDirectory(context: SetupToolContext, create = true): Promise<void> {
  const { tools, home, join } = toolPaths(context);
  const base = context.platform === "win32" ? context.environment.LOCALAPPDATA! : home;
  const components = context.platform === "win32" ? ["Cairn", "tools"] : [".local", "share", "cairn", "tools"];
  if (create) await recordToolFolders(context, base, components);
  let current = base;
  for (const component of components) {
    const parent = current;
    current = join(current, component);
    if (create) { try { await mkdir(current, { mode: 0o700 }); } catch (error) { if (!hasCode(error, "EEXIST")) throw error; } }
    if (!await inspectToolFolder(context, current)) {
      if (create) throw new Error("Tool directory disappeared");
      await requireWritableFolder(parent);
      return;
    }
  }
  await requireWritableFolder(tools);
  if (current !== tools) throw new Error("Tool directory differs");
}

/** Each folder down to the tools folder, before any is made; home's .local and its share folder are other programs' too, so only shared. */
async function recordToolFolders(context: SetupToolContext, base: string, components: readonly string[]): Promise<void> {
  const { join } = toolPaths(context);
  let current = base;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    await recordInstallWrite(setupSite(context), { kind: "folder", path: current }, await ownershipBefore(current, index < components.length - 2 ? "shared" : "created"));
  }
}

async function requireWritableFolder(directory: string): Promise<void> {
  try { await access(directory, constants.W_OK | constants.X_OK); }
  catch (error) { if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) throw new SetupToolConflict("Make the tools folder writable and searchable"); throw error; }
}

async function publishDirectory(context: SetupToolContext, source: string, target: string): Promise<void> {
  try { await lstat(target); throw new SetupToolConflict("Tool target conflicts"); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
  await recordInstallWrite(setupSite(context), { kind: "folder", path: target }, "created");
  await rename(source, target);
}

async function installHerdr(context: SetupToolContext, staging: string): Promise<string> {
  const { tools, join } = toolPaths(context);
  const target = join(tools, HERDR_DIRECTORY);
  const pin = herdrAsset(context);
  const archive = join(staging, pin.asset);
  await download(context, `https://github.com/herdrdev/herdr/releases/download/v${HERDR_RELEASE}/${pin.asset}`, archive, pin.sha256);
  const output = join(staging, "herdr");
  await mkdir(output, { mode: 0o700 });
  if (context.platform === "win32") {
    await runToolPowerShell(context, `Expand-Archive -LiteralPath ${quotePowerShell(archive)} -DestinationPath ${quotePowerShell(output)}`);
    const entries = await readdir(output);
    if (!entries.includes("herdr.exe") || !entries.includes("conpty")) throw new Error("herdr archive incomplete");
  } else {
    await rename(archive, join(output, "herdr"));
    await chmod(join(output, "herdr"), 0o700);
  }
  await publishDirectory(context, output, target);
  return target;
}

async function installCloudflared(context: SetupToolContext, staging: string): Promise<string> {
  const { tools, join } = toolPaths(context);
  const target = join(tools, "cloudflared");
  const output = join(staging, "cloudflared");
  await mkdir(output, { mode: 0o700 });
  const asset = context.platform === "win32" ? "cloudflared-windows-amd64.exe" : `cloudflared-darwin-${context.architecture === "arm64" ? "arm64" : "amd64"}.tgz`;
  const archive = join(staging, asset);
  const release = JSON.parse((await downloadBytes(context, "https://api.github.com/repos/cloudflare/cloudflared/releases/latest")).toString("utf8")) as { assets?: { name: string; browser_download_url: string; digest?: string }[] };
  const selected = release.assets?.find((candidate) => candidate.name === asset);
  if (selected === undefined || !/^sha256:[a-f0-9]{64}$/u.test(selected.digest ?? "")) throw new SetupToolConflict("cloudflared release checksum is missing");
  if (!selected.browser_download_url.startsWith("https://github.com/cloudflare/cloudflared/releases/download/")) throw new SetupToolConflict("cloudflared download URL differs");
  await download(context, selected.browser_download_url, archive, selected.digest!.slice(7));
  if (context.platform === "win32") await rename(archive, join(output, "cloudflared.exe"));
  else {
    await runToolProgram(context, "/usr/bin/tar", ["-xzf", archive, "-C", output, "cloudflared"]);
    await chmod(join(output, "cloudflared"), 0o700);
  }
  await publishDirectory(context, output, target);
  return target;
}

async function existingToolDirectory(context: SetupToolContext, tool: "herdr" | "cloudflared"): Promise<string | undefined> {
  const { tools, join } = toolPaths(context);
  const target = tool === "herdr" ? join(tools, HERDR_DIRECTORY) : join(tools, "cloudflared");
  try {
    const metadata = await lstat(target);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new SetupToolConflict("Tool target conflicts");
    if (context.platform !== "win32" && (metadata.uid !== process.getuid?.() || (metadata.mode & 0o022) !== 0)) throw new SetupToolConflict("Tool directory is not private to this user");
    const executable = join(target, `${tool}${context.platform === "win32" ? ".exe" : ""}`);
    try { if (!(await lstat(executable)).isFile()) throw new SetupToolConflict("Tool target is incomplete"); }
    catch (error) { if (hasCode(error, "ENOENT")) throw new SetupToolConflict("Tool target is incomplete"); throw error; }
    const version = (await runToolProgram(context, executable, ["--version"], context.environment, { stderr: "bytes" })).trim();
    if ((tool === "herdr" && version !== HERDR_VERSION) || (tool === "cloudflared" && !version.startsWith("cloudflared version "))) throw new SetupToolConflict("Tool target version differs");
    return target;
  } catch (error) { if (!hasCode(error, "ENOENT")) throw error; return undefined; }
}

async function checkToolUser(context: SetupToolContext): Promise<void> {
  if (context.platform === "win32") {
    const elevated = await runToolPowerShell(context, "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)");
    if (elevated.trim() !== "False") throw new SetupToolConflict("Run setup in a non-admin terminal");
  }
}

export async function preflightToolInstall(context: SetupToolContext, tool: SetupTool): Promise<void> {
  if (tool === "claude" || tool === "codex") return;
  herdrAsset(context);
  await checkToolUser(context);
  if (context.platform !== "win32") await toolShellProfile(context);
  await prepareToolsDirectory(context, false);
  if ((tool === "herdr" || tool === "cloudflared") && await existingToolDirectory(context, tool) !== undefined) return;
}

export async function installToolFiles(context: SetupToolContext, tool: SetupTool): Promise<void> {
  return withOutsideCommands(context, () => installFiles(context, tool));
}

async function installFiles(context: SetupToolContext, tool: SetupTool): Promise<void> {
  if (tool === "claude" || tool === "codex") throw new Error(`Install ${tool} before running setup.`);
  herdrAsset(context);
  await checkToolUser(context);
  if (context.platform !== "win32") await toolShellProfile(context);
  await prepareToolsDirectory(context);
  const { tools, join } = toolPaths(context);
  if (tool === "herdr" || tool === "cloudflared") {
    const existing = await existingToolDirectory(context, tool);
    if (existing !== undefined) { await exposeToolDirectory(context, existing); return; }
  }
  const staging = await mkdtemp(join(tools, ".setup-"));
  try {
    await exposeToolDirectory(context, tool === "herdr" ? await installHerdr(context, staging) : await installCloudflared(context, staging));
  } finally { await rm(staging, { recursive: true, force: true }); }
}
