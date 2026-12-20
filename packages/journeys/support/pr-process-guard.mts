import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

export function forbidProcesses(): { attempts: string[]; restore: () => void } {
  const attempts: string[] = [];
  const originals = { ...childProcess };
  const launchers = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
  for (const launcher of launchers) {
    Object.defineProperty(childProcess, launcher, { configurable: true, writable: true, value: (command: unknown) => {
      const message = `PR browser tests cannot start a process: ${launcher} ${String(command)}`;
      attempts.push(message);
      throw new Error(message);
    } });
  }
  syncBuiltinESMExports();
  return { attempts, restore: () => {
    for (const launcher of launchers) Object.defineProperty(childProcess, launcher, {
      configurable: true, writable: true, value: originals[launcher],
    });
    syncBuiltinESMExports();
  } };
}
