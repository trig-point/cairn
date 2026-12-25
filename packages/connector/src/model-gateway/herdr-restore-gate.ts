import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parse } from "smol-toml";
import { systemClock } from "@cairn/model-relay";

import type { HerdrConfigLocator } from "../herdr-server-config.ts";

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
  } catch (error) {
    return onlyUnknownKeys(error as Readonly<{ code?: unknown; stdout?: unknown; stderr?: unknown }>);
  }
}

const UNKNOWN_KEY = /^unknown config (?:section \[[^\]]+\]; ignoring section|key \S+; ignoring key)$/u;

/** Herdr keeps every other value beside a key it does not know; any other complaint can mean it uses the defaults. */
function onlyUnknownKeys({ code, stdout, stderr }: Readonly<{ code?: unknown; stdout?: unknown; stderr?: unknown }>): boolean {
  if (code !== 1 || stderr !== "" || typeof stdout !== "string") return false;
  const [heading, ...lines] = stdout.trimEnd().split("\n");
  return heading === "config: issues found" && lines.length > 0 && lines.every((line) => UNKNOWN_KEY.test(line));
}

export const HERDR_CONFIG_BACKUP = "config.toml.cairn-member-restore.json";

/** A kept backup records the value to put back at uninstall; it does not mark an open upgrade. */
export function isKeptHerdrBackup(text: string): boolean {
  try { return (JSON.parse(text) as { kept?: unknown } | null)?.kept === true; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function identity(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.size > 1_048_576n) return undefined;
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function noOpenBackup(directory: string): boolean {
  const path = join(directory, HERDR_CONFIG_BACKUP);
  try { return identity(path) !== undefined && isKeptHerdrBackup(readFileSync(path, "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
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
  private located: Readonly<{ generation: number; path: string }> | undefined;
  private finding: Promise<void> | undefined;
  private missedUntil = 0;
  /** Why the last answer was not verified, for the log. */
  public detail = "";
  /** True only when the last read found Herdr's config itself turning restore on. */
  public restoring = false;
  private readonly locate: HerdrConfigLocator;
  private readonly binding: (generation: number) => HerdrConfigBinding | undefined;
  private readonly check: Check;
  private readonly now: () => number;

  public constructor(binding: (generation: number) => HerdrConfigBinding | undefined, locate: HerdrConfigLocator,
    check: Check = checkHerdrConfig, now = systemClock.now) {
    this.locate = locate;
    this.binding = binding;
    this.check = check;
    this.now = now;
  }

  public generationChanged(generation: number | undefined): void {
    // Every agent list repeats the generation; only a new one can mean another server.
    if (generation === this.generation) return;
    this.generation = generation;
    this.cached = undefined;
    this.located = undefined;
    this.finding = undefined;
    this.missedUntil = 0;
    this.report();
  }

  public report(): RestoreRefusal | undefined {
    // A caller that never awaits verify() still needs the config found and checked.
    if (this.generation !== undefined && this.located?.generation !== this.generation && this.now() >= this.missedUntil) void this.verify();
    return this.read().reason;
  }

  public async verify(): Promise<RestoreRefusal | undefined> {
    // No await once located: the check must start before a later generation change can reach it.
    if (this.located?.generation !== this.generation) await (this.finding ??= this.findConfig().finally(() => { this.finding = undefined; }));
    const initial = this.read();
    if (initial.pending !== undefined) await initial.pending;
    const current = this.read();
    return current.reason;
  }

  private installed(): HerdrConfigBinding | undefined {
    const binding = this.generation === undefined ? undefined : this.binding(this.generation);
    return binding !== undefined && [binding.executable, binding.configPath, binding.installConfigDirectory].every(isAbsolute)
      ? binding : undefined;
  }

  /** The file the running server loads, read once per daemon generation; a failed read is retried. */
  private async findConfig(): Promise<void> {
    const generation = this.generation;
    if (generation === undefined) return;
    try {
      const binding = this.installed();
      if (binding === undefined) return;
      const found = await this.locate(binding.configPath);
      if (generation !== this.generation) return;
      if ("path" in found) this.located = { generation, path: found.path };
      else {
        this.detail = found.problem;
        this.missedUntil = this.now() + HERDR_CHECK_RETRY_MS;
      }
    } catch (error) {
      this.missedUntil = this.now() + HERDR_CHECK_RETRY_MS;
      this.detail = error instanceof Error ? error.message : "the Herdr server could not be read";
    }
  }

  private read(): { reason?: RestoreRefusal; pending?: Promise<boolean> } {
    this.restoring = false;
    let installed: HerdrConfigBinding | undefined;
    try { installed = this.installed(); }
    catch { return { reason: "herdr-config-unverified" }; }
    if (installed === undefined || this.located?.generation !== this.generation || !isAbsolute(this.located?.path ?? "")) {
      return { reason: "herdr-config-unverified" };
    }
    const binding = { ...installed, configPath: this.located!.path };
    const reason = "herdr-native-restore-unverified";
    try {
      const { configPath, installConfigDirectory } = binding;
      const before = identity(configPath);
      if (before === undefined || !noOpenBackup(installConfigDirectory)) {
        this.detail = before === undefined ? "the Herdr config is not a regular file under 1 MiB" : "an upgrade left the Herdr config backup open";
        this.cached = undefined;
        return { reason };
      }
      const key = JSON.stringify([binding.executable, configPath, installConfigDirectory, before]);
      let cached = this.cached;
      if (cached?.identity !== key || (cached.retryAt !== undefined && this.now() >= cached.retryAt)) {
        this.cached = undefined;
        const disabled = restoreDisabled(configPath);
        this.restoring = !disabled;
        if (!disabled || identity(configPath) !== before) {
          this.detail = "resume_agents_on_restore is not false";
          return { reason };
        }
        const checking: CachedCheck = { identity: key };
        checking.check = Promise.resolve().then(() => this.check(binding))
          .then(ok => {
            if (!ok) this.detail = "herdr config check did not pass";
            return ok && identity(configPath) === before && noOpenBackup(installConfigDirectory);
          })
          .catch(() => false).then(ok => {
            checking.verified = ok;
            if (!ok) checking.retryAt = this.now() + HERDR_CHECK_RETRY_MS;
            return ok;
          });
        this.cached = cached = checking;
      }
      return cached.verified === true ? {}
        : cached.verified === false || cached.check === undefined ? { reason } : { reason, pending: cached.check };
    } catch (error) {
      this.detail = `the Herdr config could not be read (${(error as NodeJS.ErrnoException).code ?? "unparsed"})`;
      return { reason };
    }
  }
}
