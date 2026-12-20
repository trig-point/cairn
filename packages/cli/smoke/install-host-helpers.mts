import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolRun } from "@cairn/host-service";

export const SMOKE_HANG_CEILING_MILLISECONDS = 300_000;

type ProcessError = Error & Readonly<{ code?: string | number | null | undefined; killed?: boolean | undefined; signal?: string | null | undefined }>;
export type SmokeExecFile = (
  executable: string,
  argumentsList: string[],
  options: Readonly<{ encoding: "utf8"; timeout: number }>,
  callback: (error: ProcessError | null, stdout: string, stderr: string) => void,
) => void;

export function runSmokeTool(executable: string, argumentsList: readonly string[], execute: SmokeExecFile = execFile): Promise<ToolRun> {
  return new Promise((settle, reject) => execute(executable, [...argumentsList], { encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
    if (error !== null && (typeof error.code !== "number" || error.killed === true || error.signal != null)) {
      reject(error);
      return;
    }
    settle({ exitCode: error === null ? 0 : error.code as number, stdout, stderr });
  }));
}

export function assertNoListeners(result: ToolRun): void {
  if (result.exitCode !== 1 || result.stdout.trim() !== "" || result.stderr.trim() !== "") {
    throw new Error("STOP: required smoke ports are occupied or could not be checked; no jobs touched");
  }
}

export async function inspectSmokeLogs(
  logDirectory: string,
  log: (text: string) => Promise<void>,
  readText: (path: string, encoding: "utf8") => Promise<string> = readFile,
): Promise<void> {
  for (const name of ["sidecar", "herdr", "connector", "tunnel"]) {
    let text: string;
    try {
      text = `${name} LOG\n${await readText(join(logDirectory, `${name}.log`), "utf8")}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      text = code === "ENOENT" ? `${name} LOG absent`
        : `${name} LOG unreadable (${code ?? "unknown"}): ${error instanceof Error ? error.message : String(error)}`;
    }
    await log(text);
  }
}
