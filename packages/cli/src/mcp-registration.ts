import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { resolveAgentCliInLoginShell } from "@cairn/host-service";
import type { OwnedCorpusDefinition } from "./corpus-launch.ts";
import { assertRegistrationTarget, RegistrationError, saveRegistrationRecord, type RegistrationDefinition, type RegistrationRecord, type RegistrationStage } from "./mcp-registration-record.ts";

const execute = promisify(execFile);
const MINIMUM_CLAUDE_VERSION = "2.1.302";

function supportedClaudeVersion(components: readonly number[]): boolean {
  if (!components.every(Number.isSafeInteger)) return false;
  const minimum = MINIMUM_CLAUDE_VERSION.split(".").map(Number);
  const difference = components.findIndex((component, index) => component !== minimum[index]);
  return difference === -1 || components[difference]! > minimum[difference]!;
}

export async function claudeWriter(environment: ConfigEnvironment & { CLAUDE_CONFIG_DIR?: string; SHELL?: string; PATH?: string }, executable?: string) {
  const home = environment.HOME;
  if (home === undefined || !isAbsolute(home)) throw new RegistrationError("Claude HOME is invalid");
  const { SHELL = process.env.SHELL, PATH = process.env.PATH } = environment;
  const lookup = executable === undefined ? await resolveAgentCliInLoginShell("claude", undefined, { ...process.env, HOME: home, SHELL, PATH }) : undefined;
  if (lookup?.found === false) throw new RegistrationError("Claude executable missing; use PATH or --claude-executable");
  const program = lookup?.executable ?? executable!;
  if (!isAbsolute(program)) throw new RegistrationError("Claude executable must be absolute");
  if (environment.CLAUDE_CONFIG_DIR !== undefined && !isAbsolute(environment.CLAUDE_CONFIG_DIR)) throw new RegistrationError("Claude config directory must be absolute");
  const env = { HOME: home, PATH: lookup?.environment.PATH ?? `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C", LC_ALL: "C",
    ...(environment.CLAUDE_CONFIG_DIR === undefined ? {} : { CLAUDE_CONFIG_DIR: environment.CLAUDE_CONFIG_DIR }) };
  const run = async (args: readonly string[]) => {
    try { const result = await execute(program, [...args], { env, cwd: home, timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true });
      return { exit: 0, stdout: result.stdout, stderr: result.stderr }; }
    catch (error) { const result = error as { code?: unknown; stdout?: string; stderr?: string };
      return { exit: typeof result.code === "number" ? result.code : null, stdout: result.stdout, stderr: result.stderr }; }
  };
  const version = await run(["--version"]);
  const found = version.stdout?.trim().match(/^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/u)?.slice(1);
  if (version.exit !== 0 || version.stderr !== "" || found === undefined || !supportedClaudeVersion(found.map(Number))) {
    throw new RegistrationError(`Claude Code ${found?.join(".") ?? "unknown"} found; requires clean version output >= ${MINIMUM_CLAUDE_VERSION}`);
  }
  return async (operation: "add" | "remove", definition: OwnedCorpusDefinition) => {
    const result = await run(operation === "add"
      ? ["mcp", "add-json", "--scope", "user", "cairn-corpus", JSON.stringify(definition.registration)]
      : ["mcp", "remove", "cairn-corpus", "--scope", "user"]);
    // Only the qualified write acknowledgement can complete ownership.
    const acknowledgement = operation === "add" ? "Added stdio MCP server cairn-corpus to user config\n"
      : `Removed MCP server cairn-corpus from user config\nFile modified: ${join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json")}\n`;
    if (result.exit === 0) return result.stdout === acknowledgement && result.stderr === "" ? "ok" as const : "unknown" as const;
    if (result.exit === 1 && result.stdout?.trim() === "" && result.stderr?.trim() === "MCP server cairn-corpus already exists in user config") return "duplicate" as const;
    if (result.exit === 1 && result.stdout?.trim() === "" && result.stderr?.trim() === 'No MCP server named "cairn-corpus" in user scope') return "absent" as const;
    return result.exit === null ? "unknown" as const : "failed" as const;
  };
}

type Writer = Awaited<ReturnType<typeof claudeWriter>>;
export async function registerClaudeCorpus(path: string, existing: RegistrationRecord | undefined, proposed: RegistrationDefinition,
  adopt: boolean, write: Writer, save = saveRegistrationRecord): Promise<void> {
  const record: RegistrationRecord = existing ?? { version: 1 };
  assertRegistrationTarget(record, proposed.claudeTarget);
  if (record.pending !== undefined && record.pending.proposed.launchDigest !== proposed.launchDigest) {
    try { await applyRegistration(path, record, record.pending.proposed, adopt, write, save); }
    catch (error) {
      if (!(error instanceof RegistrationError && error.message === "Registration failed with prior restored" && record.pending === undefined)) {
        throw new RegistrationError(`Registration recovery failed at ${path}; retry or use --adopt-claude-registration`);
      }
    }
  }
  await applyRegistration(path, record, proposed, adopt, write, save);
}

async function applyRegistration(path: string, record: RegistrationRecord, proposed: RegistrationDefinition,
  adopt: boolean, write: Writer, save: typeof saveRegistrationRecord): Promise<void> {
  record.pending ??= { id: randomUUID(), stage: "prepared", proposed, adopt, ...(record.owned === undefined ? {} : { prior: record.owned }) };
  const pending = record.pending;
  const persist = async (stage: RegistrationStage) => { pending.stage = stage; await save(path, record); };
  const invoke = async (stage: RegistrationStage, operation: "add" | "remove", definition: OwnedCorpusDefinition, restoring = false) => {
    await persist(stage);
    const result = await write(operation, definition);
    if (restoring) pending.restore = result; else pending.replacement = result;
    if (result === "ok" && operation === "add") pending.stage = restoring ? "rollback-ack" : "desired-ack";
    if ((result === "ok" || result === "absent") && operation === "remove") pending.stage = restoring ? "rollback-add" : "removed";
    await save(path, record);
    return result;
  };
  const remove = async (stage: RegistrationStage, definition: OwnedCorpusDefinition, restoring = false) => {
    const result = await invoke(stage, "remove", definition, restoring);
    if (result !== "ok" && result !== "absent") throw new RegistrationError("Registration removal failed");
  };
  const complete = async () => {
    record.owned = pending.proposed;
    delete record.failure;
    await persist("committed");
    delete record.pending;
    await save(path, record);
  };
  const restore = async () => {
    if (pending.prior === undefined) throw new RegistrationError("Registration replacement failed");
    let result = await invoke("rollback-add", "add", pending.prior, true);
    if (result === "duplicate") {
      await remove("rollback-remove", pending.prior, true);
      result = await invoke("rollback-add", "add", pending.prior, true);
    }
    if (result !== "ok") throw new RegistrationError("Registration restore failed");
    await persist("rollback-ack");
  };
  const reconcileAcknowledgement = async () => {
    if (pending.stage === "committed") {
      if (record.owned?.launchDigest !== pending.proposed.launchDigest) throw new RegistrationError("Registration commit differs");
      delete record.failure;
      delete record.pending; await save(path, record); return true;
    }
    if (pending.stage === "desired-ack") { await complete(); return true; }
    if (pending.stage === "rollback-remove") await remove("rollback-remove", pending.prior!, true);
    if (pending.stage === "rollback-add" || pending.stage === "rollback-remove") await restore();
    if (pending.stage === "rollback-ack") {
      record.owned = pending.prior!;
      record.failure = { replacement: pending.replacement!, restore: pending.restore! };
      delete record.pending; await save(path, record);
      throw new RegistrationError("Registration failed with prior restored");
    }
    return false;
  };
  if (await reconcileAcknowledgement()) return;
  if (pending.stage === "prepared") {
    // A saved preparation lets a rerun recover before the first CLI write.
    await save(path, record);
    await persist(pending.prior === undefined ? "fresh-add" : "managed-remove");
  }
  if (pending.stage === "fresh-add") {
    const result = await invoke("fresh-add", "add", pending.proposed);
    if (result === "ok") { await persist("desired-ack"); await complete(); return; }
    if (result !== "duplicate" || !(adopt || pending.adopt)) throw new RegistrationError(result === "duplicate" ? "Registration ownership is missing" : "Registration add failed");
    pending.adopt = true;
    await persist("managed-remove");
  }
  if (pending.stage === "managed-remove") { await remove("managed-remove", pending.proposed); await persist("removed"); }
  let result = await invoke("desired-add", "add", pending.proposed);
  if (result === "duplicate") {
    await remove("managed-remove", pending.proposed);
    result = await invoke("desired-add", "add", pending.proposed);
  }
  if (result !== "ok") {
    await restore();
    record.owned = pending.prior!;
    record.failure = { replacement: pending.replacement!, restore: pending.restore! };
    delete record.pending; await save(path, record);
    throw new RegistrationError("Registration failed with prior restored");
  }
  await persist("desired-ack"); await complete();
}
