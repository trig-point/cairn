import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parse } from "smol-toml";
import { systemClock } from "@cairn/model-relay";

type RestoreRefusal = "herdr-config-unverified" | "herdr-native-restore-unverified";
export type HerdrConfigBinding = Readonly<{ executable: string; configPath: string; installConfigDirectory: string }>;
type Check = (binding: HerdrConfigBinding) => Promise<boolean>;
type ConfigCommand = (executable: string, args: string[], options: {
  encoding: "utf8"; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; killSignal: "SIGKILL";
}) => Promise<{ stdout: string; stderr: string }>;
type CachedCheck = { identity: string; verified?: boolean; check?: Promise<boolean>; retryAt?: number };
export const HERDR_CHECK_RETRY_MS = 1_000;

const run = promisify(execFile);
const systemConfigCommand: ConfigCommand = (executable, args, options) => run(executable, args, { ...options, windowsHide: true });

export async function checkHerdrConfig({ executable, configPath }: HerdrConfigBinding, command: ConfigCommand = systemConfigCommand): Promise<boolean> {
  try {
    const result = await command(executable, ["config", "check"], {
      encoding: "utf8", env: { HERDR_CONFIG_PATH: configPath, PATH: "/usr/bin:/bin" },
      timeout: 2_000, maxBuffer: 16_384, killSignal: "SIGKILL",
    });
    return result.stdout === "config: ok\n" && result.stderr === "";
  } catch {
    return false;
  }
}

function identity(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.size > 1_048_576n) return undefined;
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function backupAbsent(directory: string): boolean {
  try { lstatSync(join(directory, "config.toml.cairn-member-restore.json")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  return false;
}

function restoreDisabled(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 1_048_576) return false;
    const session = parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)), {
      integersAsBigInt: "asNeeded",
    }).session;
    return typeof session === "object" && session !== null && !Array.isArray(session)
      && "resume_agents_on_restore" in session && session.resume_agents_on_restore === false;
  } finally { closeSync(fd); }
}

export class HerdrRestoreGate {
  private generation: number | undefined;
  private cached: CachedCheck | undefined;
  private readonly binding: (generation: number) => HerdrConfigBinding | undefined;
  private readonly check: Check;
  private readonly now: () => number;

  public constructor(binding: (generation: number) => HerdrConfigBinding | undefined, check: Check = checkHerdrConfig, now = systemClock.now) {
    this.binding = binding;
    this.check = check;
    this.now = now;
  }

  public generationChanged(generation: number | undefined): void {
    this.generation = generation;
    this.cached = undefined;
    this.report();
  }

  public report(): RestoreRefusal | undefined {
    return this.read().reason;
  }

  public async verify(): Promise<RestoreRefusal | undefined> {
    const initial = this.read();
    if (initial.pending !== undefined) await initial.pending;
    const current = this.read();
    return current.reason;
  }

  private read(): { reason?: RestoreRefusal; pending?: Promise<boolean> } {
    let binding: HerdrConfigBinding | undefined;
    try { binding = this.generation === undefined ? undefined : this.binding(this.generation); }
    catch { return { reason: "herdr-config-unverified" }; }
    if (binding === undefined || ![binding.executable, binding.configPath, binding.installConfigDirectory].every(isAbsolute)) {
      return { reason: "herdr-config-unverified" };
    }
    const reason = "herdr-native-restore-unverified";
    try {
      const { configPath, installConfigDirectory } = binding;
      const before = identity(configPath);
      if (before === undefined || !backupAbsent(installConfigDirectory)) {
        this.cached = undefined;
        return { reason };
      }
      const key = JSON.stringify([binding.executable, configPath, installConfigDirectory, before]);
      let cached = this.cached;
      if (cached?.identity !== key || (cached.retryAt !== undefined && this.now() >= cached.retryAt)) {
        this.cached = undefined;
        if (!restoreDisabled(configPath) || identity(configPath) !== before) return { reason };
        const checking: CachedCheck = { identity: key };
        checking.check = Promise.resolve().then(() => this.check(binding))
          .then(ok => ok && identity(configPath) === before && backupAbsent(installConfigDirectory))
          .catch(() => false).then(ok => {
            checking.verified = ok;
            if (!ok) checking.retryAt = this.now() + HERDR_CHECK_RETRY_MS;
            return ok;
          });
        this.cached = cached = checking;
      }
      return cached.verified === true ? {}
        : cached.verified === false || cached.check === undefined ? { reason } : { reason, pending: cached.check };
    } catch {
      return { reason };
    }
  }
}
