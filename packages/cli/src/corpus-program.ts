import { delimiter, isAbsolute, join, win32 } from "node:path";
import { requireProgram } from "./corpus-files.ts";

async function pinnedWindowsCorpusProgram(environment: NodeJS.ProcessEnv, tool: string, check: typeof requireProgram): Promise<string> {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (root === undefined || !win32.isAbsolute(root)) throw new Error("CORPUS_TOOL_UNAVAILABLE: ssh pin");
  const program = win32.join(root, "System32", "OpenSSH", `${tool}.exe`);
  try { await check(program); return program; } catch { throw new Error("CORPUS_TOOL_UNAVAILABLE: ssh pin"); }
}

export async function discoverCorpusProgram(environment: NodeJS.ProcessEnv, tool: string, platform = process.platform, check = requireProgram): Promise<string> {
  if (platform === "win32" && (tool === "ssh" || tool === "ssh-keygen")) return pinnedWindowsCorpusProgram(environment, tool, check);
  const extensions = platform === "win32" ? (environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((extension) => /^\.(?:com|exe)$/iu.test(extension)) : [""];
  for (const directory of (environment.PATH ?? "").split(platform === "win32" ? ";" : delimiter)) {
    if (!(platform === "win32" ? win32.isAbsolute(directory) : isAbsolute(directory))) continue;
    for (const extension of extensions) {
      const candidate = platform === "win32" ? win32.join(directory, `${tool}${extension}`) : join(directory, `${tool}${extension}`);
      try { await check(candidate); return candidate; } catch { continue; }
    }
  }
  throw new Error(`CORPUS_TOOL_UNAVAILABLE: ${tool}`);
}
