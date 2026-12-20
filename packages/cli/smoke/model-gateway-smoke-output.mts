type SmokeOutputStream = Pick<NodeJS.WritableStream, "write">;

const SAFE_TEAMCLAUDE_LOG_SHAPES = [
  /^={60}$/u,
  /^ {2}TeamClaude Proxy$/u,
  /^ {2}Bind:\s+127\.0\.0\.1:\d+ \(localhost only\)$/u,
  /^ {2}Accounts:\s+\d+$/u,
  /^ {2}Threshold:\s+\d+%$/u,
  /^\[TeamClaude\] Health status: (?:healthy|starting|unhealthy)$/u,
  /^Listening on port \d+ with \d+ account\(s\)$/u,
];

const SAFE_SMOKE_OUTPUT_SHAPES = [
  /^SMOKE_SKIPPED_LOGIN_RETRY_EXIT=0$/u,
  /^SMOKE_(?:PROCESS_EXIT|FRESH_INSTALL_EXIT|LOGIN_INSTRUCTIONS_EXIT|TEAMCLAUDE_SERVER_ABSENT_EXIT|EMPTY_VOLUME_RERUN_EXIT|EMPTY_VOLUME_RERUN_STATE_EXIT|CLEANUP_EXIT|TEAMCLAUDE_LOGS_EXIT)=\d+$/u,
  /^SMOKE_INSPECT_[A-Za-z0-9_.-]+_EXIT=\d+$/u,
  /^SMOKE_CONTAINERS=cairn-gw-smoke-[a-z0-9-]+-teamclaude,cairn-gw-smoke-[a-z0-9-]+-teamclaude-login,cairn-gw-smoke-[a-z0-9-]+-codex-lb$/u,
  /^SMOKE_LOOPBACK_PORTS=teamclaude-unstarted:\d+,codex-lb-dashboard:\d+,codex-lb-oauth:\d+$/u,
  /^SMOKE_CLEANUP_SKIP_(?:CONTAINER|VOLUME)=cairn-gw-smoke-[a-z0-9-]+: identity changed$/u,
  /^SMOKE_CLEANUP_FAILED=cleanup failed$/u,
  /^SMOKE_FAILED=check failed$/u,
  /^cairn: helper telemetry unavailable$/u,
];

export type FilteredTeamClaudeLogs = Readonly<{ safeLines: readonly string[]; suppressedLineCount: number }>;

export function filterTeamClaudeLogLines(logText: string): FilteredTeamClaudeLogs {
  const safeLines: string[] = [];
  let suppressedLineCount = 0;
  for (const line of logText.split(/\r?\n/u).filter((entry) => entry.length > 0)) {
    if (SAFE_TEAMCLAUDE_LOG_SHAPES.some((shape) => shape.test(line))) safeLines.push(line);
    else suppressedLineCount += 1;
  }
  return { safeLines, suppressedLineCount };
}

export class SafeSmokeOutput {
  private suppressedLineCount = 0;
  private flushed = false;

  public writeLine(stream: SmokeOutputStream, line: string): void {
    if (SAFE_TEAMCLAUDE_LOG_SHAPES.some((shape) => shape.test(line))
      || SAFE_SMOKE_OUTPUT_SHAPES.some((shape) => shape.test(line))) {
      stream.write(`${line}\n`);
      return;
    }
    this.suppressedLineCount += 1;
  }

  public suppress(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Suppressed line count is invalid.");
    this.suppressedLineCount += count;
  }

  public flush(stream: SmokeOutputStream): void {
    if (this.flushed) return;
    this.flushed = true;
    stream.write(`SMOKE_SUPPRESSED_LINES=${this.suppressedLineCount}\n`);
  }
}
