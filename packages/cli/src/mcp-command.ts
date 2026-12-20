import { MemberHandoffPending } from "./member-handoff-guard.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { parseArgs } from "node:util";
import { ConfigResolutionError } from "@cairn/contract/config";
import { CorpusLaunchError } from "./corpus-launch.ts";
import { installClaudeCorpus, type McpInstallContext } from "./mcp-install.ts";
import { RegistrationError } from "./mcp-registration-record.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { MuxPreparationError, preparePinnedMux, resetPinnedMux, takeMuxInstallLock } from "./mcp-mux-runtime.ts";
import { RESTART_USAGE, RestartRefusal, runRestartCorpus, type RestartHooks } from "./corpus-restart-command.ts";

export { withCorpusPublicationLock } from "./mcp-mux-runtime.ts";
export const MCP_USAGE = `  cairn mcp prepare|reset|install [--claude-executable <absolute path>] [--adopt-claude-registration]\n${RESTART_USAGE}`;

type McpContext = McpInstallContext & Readonly<{ print: (line: string) => void; warn: (line: string) => void }>;

/** A deploy holding the publication lock passes it in `hooks`; omitted context fields come from this process. */
export async function runMcpCommand(argumentsList: readonly string[], hooks: Partial<McpContext> & RestartHooks = {}): Promise<number> {
  const context: McpContext = { environment: process.env, platform: process.platform, architecture: process.arch,
    print: line => { process.stdout.write(`${line}\n`); }, warn: line => { process.stderr.write(`${line}\n`); }, ...hooks };
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    if (argumentsList[0] === "restart-corpus") {
      exitCode = await runRestartCorpus(argumentsList.slice(1), context, hooks, context.print);
    } else if (argumentsList[0] === "install") {
      const { values } = parseArgs({ args: [...argumentsList.slice(1)], strict: true, allowPositionals: false,
        options: { "claude-executable": { type: "string" }, "adopt-claude-registration": { type: "boolean" } } });
      await installClaudeCorpus(context, { adopt: values["adopt-claude-registration"] === true,
        ...(values["claude-executable"] === undefined ? {} : { executable: values["claude-executable"] }) }, hooks.publicationLock);
      context.print("Registration saved");
      context.print("Alias cleanup: claude mcp remove cairn --scope user");
      exitCode = 0;
    } else if (argumentsList.length !== 1 || !["prepare", "reset"].includes(argumentsList[0]!)) {
      context.warn(MCP_USAGE);
      exitCode = 2;
    } else {
      const lock = await installWait(context, "Acquiring MCP install lock", context.progressClock ?? admissionClock, () => takeMuxInstallLock(context));
      try {
        if (argumentsList[0] === "reset") {
          await installWait(context, "Resetting MCP mux", context.progressClock ?? admissionClock, () => resetPinnedMux(context));
          context.print("mcp-mux removed");
        } else {
          await installWait(context, "Preparing MCP mux", context.progressClock ?? admissionClock, () => preparePinnedMux(context));
          context.print("mcp-mux ready");
        }
      } finally { lock.release(); }
      exitCode = 0;
    }
  } catch (error) {
    const failure = mcpFailure(error, argumentsList[0]);
    context.warn(failure.message);
    exitCode = failure.exitCode;
  } finally { await emitCommandRun("mcp-command.ts", started, exitCode, context.environment); }
  return exitCode;
}

function mcpFailure(error: unknown, action: string | undefined): Readonly<{ message: string; exitCode: number }> {
  if (error instanceof RestartRefusal) return { message: error.message, exitCode: error.exitCode };
  if (error instanceof ConfigResolutionError || error instanceof MemberHandoffPending) return { message: error.message, exitCode: 1 };
  if (error instanceof CorpusLaunchError) return { message: error.message, exitCode: error.exitCode };
  if (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS")) return { message: MCP_USAGE, exitCode: 2 };
  if (error instanceof MuxPreparationError) return { message: error.message, exitCode: error.code === "platform-unqualified" ? 2 : 1 };
  if (error instanceof RegistrationError) return { message: error.message, exitCode: 1 };
  const message = { install: "Registration could not be saved", "restart-corpus": "Corpus restart failed" }[action ?? ""] ?? "mcp-mux preparation failed";
  const cause = fileCause(error);
  return { message: cause === undefined ? message : `${message}: ${cause}`, exitCode: 1 };
}

/** A file error's code and path carry no secret; any other cause stays hidden. */
function fileCause(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string" || !/^E[A-Z]+$/u.test(error.code)) return undefined;
  const code = error.code === "ENOENT" ? "missing" : error.code;
  return "path" in error && typeof error.path === "string" ? `${code} ${error.path}` : code;
}
