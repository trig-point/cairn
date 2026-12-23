import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";
import type { OwnedCorpusDefinition } from "./corpus-launch.ts";
import { parse as parseToml } from "smol-toml";
import { readOptionalText } from "./optional-text.ts";

/** Where Claude or Codex keeps its user config, honouring CLAUDE_CONFIG_DIR and CODEX_HOME. */
export function configFile(cli: "claude" | "codex", environment: Readonly<{ CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string }>, home: string): string {
  return cli === "claude" ? join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json") : join(environment.CODEX_HOME || join(home, ".codex"), "config.toml");
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a table");
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The entry, or nothing when the file or the entry is absent; throws when the file cannot be read or parsed. */
export async function registeredEntry(cli: "claude" | "codex", file: string): Promise<unknown> {
  const text = await readOptionalText(file);
  if (text === undefined) return undefined;
  const servers = field(cli === "claude" ? JSON.parse(text) : parseToml(text), cli === "claude" ? "mcpServers" : "mcp_servers");
  return servers === undefined ? undefined : field(servers, "cairn-corpus");
}

export class RegistrationError extends Error {}
export type RegistrationDefinition = OwnedCorpusDefinition & Readonly<{ claudeTarget: string }>;
export function claudeTarget(environment: Readonly<{ HOME?: string; CLAUDE_CONFIG_DIR?: string }>): string {
  if (environment.HOME === undefined || !isAbsolute(environment.HOME)
    || (environment.CLAUDE_CONFIG_DIR !== undefined && !isAbsolute(environment.CLAUDE_CONFIG_DIR))) throw new RegistrationError("Claude target is invalid");
  return environment.CLAUDE_CONFIG_DIR === undefined ? `default:${resolve(environment.HOME)}` : resolve(environment.CLAUDE_CONFIG_DIR);
}
export function assertRegistrationTarget(record: RegistrationRecord | undefined, target: string): void {
  if ([record?.owned, record?.pending?.proposed].some(definition => definition !== undefined && definition.claudeTarget !== target)) {
    throw new RegistrationError("Registration target ownership is missing");
  }
}
export type RegistrationStage = "prepared" | "fresh-add" | "managed-remove" | "removed" | "desired-add" | "desired-ack" | "rollback-add" | "rollback-remove" | "rollback-ack" | "committed";
type WriteResult = "ok" | "duplicate" | "absent" | "failed" | "unknown";
type RegistrationPending = {
  id: string; stage: RegistrationStage; proposed: RegistrationDefinition; prior?: RegistrationDefinition; adopt: boolean;
  replacement?: WriteResult; restore?: WriteResult;
};
export type RegistrationRecord = { version: 1; owned?: RegistrationDefinition; pending?: RegistrationPending; failure?: { replacement: WriteResult; restore?: WriteResult } };
const stages: readonly string[] = ["prepared", "fresh-add", "managed-remove", "removed", "desired-add", "desired-ack", "rollback-add", "rollback-remove", "rollback-ack", "committed"];
const results: readonly string[] = ["ok", "duplicate", "absent", "failed", "unknown"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function checkedDefinition(value: RegistrationDefinition): void {
  const targetPath = typeof value.claudeTarget === "string" ? value.claudeTarget.replace(/^default:/u, "") : "";
  if (!isAbsolute(targetPath) || resolve(targetPath) !== targetPath) throw new Error("target");
  if (value.version !== 1 || value.name !== "cairn-corpus" || value.scope !== "user" || value.registration.command !== "/usr/bin/env"
    || !Array.isArray(value.registration.args) || !value.registration.args.every(argument => typeof argument === "string")
    || Object.keys(value.registration.env).length !== 0 || !Array.isArray(value.prefix)
    || Object.keys(value).some(key => !["version", "scope", "name", "namespace", "namespaceId", "installIdentity", "environmentRevision", "launchDigest", "pinDigest", "environment", "prefix", "registration", "claudeTarget"].includes(key))
    || Object.keys(value.registration).some(key => !["command", "args", "env"].includes(key))
    || JSON.stringify(value.registration.args.slice(0, value.prefix.length)) !== JSON.stringify(value.prefix)
    || value.registration.args.length !== value.prefix.length + 3
    || value.registration.args[value.prefix.length] !== "--isolated"
    || JSON.stringify(value.prefix.slice(0, -1)) !== JSON.stringify(["-i", ...Object.entries(value.environment).map(([key, entry]) => `${key}=${entry}`)])
    || !Object.values(value.environment).every(entry => typeof entry === "string")
    || ![value.installIdentity, value.environmentRevision, value.pinDigest, value.launchDigest].every(entry => /^[a-f0-9]{64}$/u.test(entry))
    || value.namespaceId !== hash({ installIdentity: value.installIdentity, environmentRevision: value.environmentRevision }).slice(0, 8)
    || value.namespace !== (process.platform === "win32" ? join(value.environment.HOME!, ".cm", value.namespaceId) : `${value.environment.HOME}/.cm/${value.namespaceId}`)
    || value.launchDigest !== hash({ registration: value.registration, environment: value.environment })) throw new Error("definition");
}

function checkedRecord(record: RegistrationRecord): RegistrationRecord {
  if (record.version !== 1 || Object.keys(record).some(key => !["version", "owned", "pending", "failure"].includes(key))) throw new Error("record");
  if (record.owned !== undefined) checkedDefinition(record.owned);
  const pending = record.pending;
  if (pending !== undefined) checkedPending(record, pending);
  if (record.owned === undefined && pending === undefined) throw new Error("empty");
  if (record.failure !== undefined && (!results.includes(record.failure.replacement)
    || (record.failure.restore !== undefined && !results.includes(record.failure.restore)))) throw new Error("failure");
  return record;
}

export async function readRegistrationRecord(path: string): Promise<RegistrationRecord | undefined> {
  let metadata;
  try { metadata = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (!metadata.isFile() || (process.platform !== "win32" && (metadata.uid !== process.getuid?.() || (metadata.mode & 0o777) !== 0o600)) || metadata.size > 256 * 1024) {
    throw new RegistrationError("Registration record is unsafe");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (process.platform === "win32") {
      const identity = nativeHandleIdentity(await handle.stat({ bigint: true }));
      if (!isPrivateNativeReading(await inspectNativeFile(path, "file"), path, identity)) throw new RegistrationError("Registration record is unsafe");
    }
    let contents: string;
    try { contents = await handle.readFile("utf8"); }
    catch { throw new RegistrationError("Registration record could not be read"); }
    try { return checkedRecord(JSON.parse(contents) as RegistrationRecord); }
    catch { throw new RegistrationError("Registration record is malformed"); }
  }
  finally { await handle.close(); }
}

export async function saveRegistrationRecord(path: string, record: RegistrationRecord): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
    await rename(temporary, path);
    // Windows refuses directory fsync, so rename durability across power loss is not guaranteed.
    if (process.platform !== "win32") {
      const directory = await open(dirname(path), constants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally {
    await handle.close();
    await unlink(temporary).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

function checkedPending(record: RegistrationRecord, pending: RegistrationPending): void {
  if (!stages.includes(pending.stage) || typeof pending.adopt !== "boolean" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(pending.id)
    || Object.keys(pending).some(key => !["id", "stage", "proposed", "prior", "adopt", "replacement", "restore"].includes(key))
    || [pending.replacement, pending.restore].some(result => result !== undefined && !results.includes(result))) throw new Error("pending");
  checkedDefinition(pending.proposed);
  if (pending.prior !== undefined) checkedDefinition(pending.prior);
  if (pending.prior !== undefined && pending.prior.claudeTarget !== pending.proposed.claudeTarget) throw new Error("target");
  assertRegistrationTarget(record, pending.proposed.claudeTarget);
  if ((pending.stage.startsWith("rollback") && pending.prior === undefined)
    || (["managed-remove", "removed", "desired-add"].includes(pending.stage) && pending.prior === undefined && !pending.adopt)
    || (pending.stage === "fresh-add" && pending.prior !== undefined)
    || (pending.stage === "desired-ack" && pending.replacement !== "ok")
    || (pending.stage === "rollback-ack" && pending.restore !== "ok")
    || (pending.stage !== "committed" && record.owned?.launchDigest !== pending.prior?.launchDigest)
    || (pending.stage.startsWith("rollback") && (pending.replacement === undefined || pending.replacement === "ok"))
    || (pending.stage === "committed" && (pending.replacement !== "ok" || record.owned?.launchDigest !== pending.proposed.launchDigest))) throw new Error("stage");
}
