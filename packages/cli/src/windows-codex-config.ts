import { stat } from "node:fs/promises";
import { join, win32 } from "node:path";
import type { CairnConfigInput } from "@cairn/contract/config";
import { createWindowsAgentCliResolver, type AgentCliResolver } from "@cairn/host-service";

export async function setWindowsCodexPath(
  config: CairnConfigInput,
  platform: NodeJS.Platform,
  resolveCli: AgentCliResolver | undefined,
  problems: string[],
): Promise<readonly string[]> {
  if (platform !== "win32" || config.connector === undefined) return [];
  const lookUp = resolveCli ?? createWindowsAgentCliResolver();
  const configured = config.connector.transcript?.codexExecutablePath;
  if (configured !== undefined) {
    if (win32.basename(configured).toLowerCase() !== "codex.exe" || !(await nativeCodexFile(configured))) {
      // On a machine that no longer has Codex, its saved path stops nothing.
      const codex = await lookUp("codex");
      if (codex.found || codex.absent !== true && codex.deselected !== true) problems.push("connector.transcript.codexExecutablePath must name an existing codex.exe");
    }
    return [];
  }
  const lookup = await lookUp("codex");
  if (!lookup.found) return [];
  const packageRoot = join(lookup.directory, "node_modules", "@openai", "codex");
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const nativePackage = `codex-win32-${process.arch}`;
  const vendorRoots = [
    join(packageRoot, "node_modules", "@openai", nativePackage, "vendor", triple),
    join(lookup.directory, "node_modules", "@openai", nativePackage, "vendor", triple),
    join(packageRoot, "vendor", triple),
  ];
  const candidates = [join(lookup.directory, "codex.exe"),
    ...vendorRoots.flatMap((root) => [join(root, "bin", "codex.exe"), join(root, "codex", "codex.exe")])];
  for (const candidate of candidates) {
    if (await nativeCodexFile(candidate)) {
      config.connector.transcript = { ...config.connector.transcript, codexExecutablePath: candidate };
      return [];
    }
  }
  return ["Codex executable not found; set connector.transcript.codexExecutablePath to codex.exe"];
}

async function nativeCodexFile(path: string): Promise<boolean> {
  if (!(await regularFile(path))) return false;
  try {
    // Scoop's codex.exe launches another process, so its exit cannot prove the writer has stopped.
    await stat(`${path.slice(0, -4)}.shim`);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    if (code === "EACCES" || code === "EPERM") return false;
    throw error;
  }
}

async function regularFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}
