import { emitCommandRun } from "./command-telemetry.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { connect } from "node:net";
import { parseArgs } from "node:util";
import { DEFAULT_SETTINGS_RESET_TIMEOUT_MILLISECONDS, loadConfig, resolveModelSettingsPaths, type ConfigEnvironment } from "@cairn/contract/config";

export const SETTINGS_USAGE = "  cairn settings reset KEY|--all [--config <absolute config path>]";
const MAX_REPLY_BYTES = 1_048_576;
const RESET_KEY_PATTERN = /^(?:MODEL|EFFORT|POOL)_[A-Z][A-Z0-9_]*$/u;

type SettingsResetRequest = Readonly<{ key: string; configPath?: string }>;

function parseSettingsArguments(argumentList: readonly string[]): SettingsResetRequest {
  const parsed = parseArgs({
    args: [...argumentList], strict: true, allowPositionals: true,
    options: { all: { type: "boolean" }, config: { type: "string" } },
  });
  const [command, key] = parsed.positionals;
  const resetAll = parsed.values.all === true;
  if (command !== "reset" || parsed.positionals.length !== (resetAll ? 1 : 2)
    || (!resetAll && (key === undefined || !RESET_KEY_PATTERN.test(key)))) {
    throw new Error("settings-usage");
  }
  return {
    key: resetAll ? "all" : key!,
    ...(parsed.values.config === undefined ? {} : { configPath: parsed.values.config }),
  };
}

export async function requestSettingsReset(socketPath: string, key: string): Promise<unknown> {
  return await new Promise<unknown>((resolveReply, rejectReply) => {
    const socket = connect(socketPath);
    let replyBytes = Buffer.alloc(0);
    let settled = false;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectReply(new Error("reset-failed"));
    };
    socket.setTimeout(DEFAULT_SETTINGS_RESET_TIMEOUT_MILLISECONDS, fail);
    socket.on("error", fail);
    socket.on("connect", () => socket.write(`${JSON.stringify({ key })}\n`));
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (replyBytes.length + chunk.length > MAX_REPLY_BYTES) {
        fail();
        return;
      }
      replyBytes = Buffer.concat([replyBytes, chunk]);
      const newline = replyBytes.indexOf(10);
      if (newline === -1) return;
      try {
        if (replyBytes.subarray(newline + 1).toString("utf8").trim() !== "") throw new Error();
        const response: unknown = JSON.parse(replyBytes.subarray(0, newline).toString("utf8"));
        if (typeof response !== "object" || response === null || Array.isArray(response)) throw new Error();
        const fields = response as Record<string, unknown>;
        if (fields.ok !== true || !Object.hasOwn(fields, "result")
          || Object.keys(fields).length !== 2) throw new Error();
        settled = true;
        socket.destroy();
        resolveReply(fields.result);
      } catch {
        fail();
      }
    });
    socket.on("close", () => { if (!settled) fail(); });
  });
}

async function runSettings(
  argumentList: readonly string[],
  options: ProgressContext & Readonly<{
    clock?: Pick<AdmissionClock, "now" | "schedule">;
    environment: ConfigEnvironment;
    print: (line: string) => void;
    warn: (line: string) => void;
  }>,
): Promise<number> {
  let request: SettingsResetRequest;
  try {
    request = parseSettingsArguments(argumentList);
  } catch {
    options.warn(`cairn: invalid settings reset command\n${SETTINGS_USAGE}`);
    return 2;
  }
  try {
    return await installWait(options, "resetting settings", options.clock ?? admissionClock, async endLine => {
      const config = await loadConfig({ environment: options.environment,
        ...(request.configPath === undefined ? {} : { configPath: request.configPath }), onWarning: options.warn });
      const paths = resolveModelSettingsPaths(config.connector?.paths.stateRoot, options.environment);
      await requestSettingsReset(paths.resetSocketPath, request.key);
      endLine();
      options.print("settings reset applied");
      return 0;
    }, code => code === 0);
  } catch {
    options.warn("cairn: settings reset failed");
    return 1;
  }
}

export async function runSettingsCommand(argumentList: readonly string[], options: Parameters<typeof runSettings>[1]): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try { exitCode = await runSettings(argumentList, options); return exitCode; }
  finally { await emitCommandRun("settings.ts", started, exitCode, options.environment); }
}
