import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Command tests replace this probe because child startup time varies under load.
export type NodeVersionProbe = (program: string, environment: NodeJS.ProcessEnv) => Promise<string>;

export const probeNodeVersion: NodeVersionProbe = async (program, environment) => {
  const result = await promisify(execFile)(program, ["--version"], { env: environment, timeout: 5_000, windowsHide: true });
  return result.stdout;
};
