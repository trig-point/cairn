import { readFileSync } from "node:fs";
import type childProcess from "node:child_process";
import type { ToolRun } from "./launchd.js";

export function toolRun(answer: unknown, exitCode = 0): ToolRun {
  return { exitCode, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" };
}

export function readAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "read", volume: "00000001", fileId: "0000000100000002",
    owner: "S-1-5-21-1", user: "S-1-5-21-1", reparse: false, private: true,
    realPath: "C:\\scratch\\test\\file", ...overrides,
  };
}

interface NativeFilePeerOptions {
  errors: readonly (number | null | undefined)[];
  read: (path: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
  onReplace?: (attempt: number, timeout: number) => void;
  onMove?: (source: string, target: string) => Promise<void>;
  failureStep?: () => string;
  errorMessage?: string;
}

export function nativeFilePeer(options: NativeFilePeerOptions): typeof childProcess.execFile {
  if (options.errors.length === 0) throw new Error("Native file peer requires a scripted result");
  let attempts = 0;
  return ((_program: string, argumentsList: string[], processOptions: { timeout: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    const script = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    void (async () => {
      if (script.includes("# cairn-operation: native-file-replace")) {
        attempts += 1;
        options.onReplace?.(attempts, processOptions.timeout);
        const nativeErrorCode = options.errors[Math.min(attempts - 1, options.errors.length - 1)];
        if (nativeErrorCode === 0) {
          if (options.onMove) {
            const paths = script.match(/\[CairnNativeFileApi\]::Replace\('((?:''|[^'])*)', '((?:''|[^'])*)'\)/u);
            const source = paths?.[1];
            const target = paths?.[2];
            if (source === undefined || target === undefined) throw new Error("Native file peer did not receive replacement paths");
            await options.onMove(source.replaceAll("''", "'"), target.replaceAll("''", "'"));
          }
          callback(null, toolRun({ status: "moved" }).stdout, "");
        } else {
          const answer = { status: "failed", step: options.failureStep?.() ?? "move-file-replace-write-through",
            message: "Access is denied", nativeErrorCode };
          callback(Object.assign(new Error(options.errorMessage ?? answer.message), { code: 1 }), toolRun(answer, 1).stdout, "");
        }
      } else {
        const path = script.match(/\$path = '((?:''|[^'])*)'/u)?.[1];
        if (path === undefined) throw new Error("Native file peer did not receive an inspection path");
        callback(null, toolRun(await options.read(path.replaceAll("''", "'"))).stdout, "");
      }
    })().catch((error: Error) => callback(error, "", error.message));
    return {};
  }) as typeof childProcess.execFile;
}
