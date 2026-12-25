import { realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { isCodexSemVer, isHarnessVersion } from "@cairn/contract/fleet";
import { shellArguments } from "./managed-pane-launch.ts";

type PaneCli = "codex" | "claude";
export type PaneShellFamily = "posix" | "ps" | "cmd";
type VersionReading = Readonly<{ kind: "version"; value: string }> | Readonly<{ kind: "unreadable" | "not-requested" }>;
export type PaneCliReading = Readonly<{ kind: "absent" | "non-file" }> | Readonly<{
  kind: "file"; path: string; cwd: string; home: string; cliHome: string; shellPath: string; sqliteHome: string; version: VersionReading;
}>;
type ProbeOptions = Readonly<{ version?: boolean; executable?: string }>;
type ProbeCommand = Readonly<{ text: string; script?: { path: string; body: string } }>;

export function classifyPaneCliShell(platform: NodeJS.Platform, name: string): PaneShellFamily | undefined {
  if (platform === "win32") {
    const basename = win32.basename(name).replace(/\.exe$/iu, "").toLowerCase();
    if (basename === "cmd") return "cmd";
    return /^(?:powershell|pwsh)$/u.test(basename) ? "ps" : undefined;
  }
  return /^(?:sh|bash|zsh)$/u.test(posix.basename(name).replace(/^-/u, "").toLowerCase()) ? "posix" : undefined;
}

export function buildPaneCliProbe(shell: PaneShellFamily, cli: PaneCli, output: string, options: ProbeOptions = {}): ProbeCommand | undefined {
  switch (shell) {
    case "posix": return { text: posixProbe(cli, output, options) };
    case "ps": return { text: powerShellProbe(cli, output, options.version === true) };
    case "cmd": return cmdProbe(cli, output, options.version === true);
  }
}

function posixProbe(cli: PaneCli, output: string, options: ProbeOptions): string {
  const home = cli === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const resolve = `hash -r; cairn_path="$(command -v ${cli})"; cairn_kind=non-file; cairn_status=; cairn_version=; `
    + `case "$cairn_path" in "") cairn_kind=absent ;; */${cli}) `
    + `[ ! -f "$cairn_path" ] || [ ! -x "$cairn_path" ] || cairn_kind=file ;; esac`;
  const selected = options.executable === undefined ? '"$cairn_path"' : shellArguments([options.executable]);
  const version = options.version !== true ? ""
    : `; if [ "$cairn_kind" = file ]; then cairn_version=$(${selected} --version </dev/null 2>/dev/null; cairn_exit=$?; printf '.'; exit "$cairn_exit"); cairn_status=$?; cairn_version=\${cairn_version%.}; fi`;
  // A child sees the exported CLI home and PATH that the executable will inherit.
  const frame = shellArguments([`printf '%s\\0' "$1" "$2" "$3" "$HOME" "$${home}" "$PATH" "$CODEX_SQLITE_HOME" "$4" "$5"`]);
  return `(set +x; ${resolve}${version}; command /bin/sh -c ${frame} cairn "$cairn_kind" "$cairn_path" "$(pwd -P)" "$cairn_status" "$cairn_version" > ${shellArguments([output])}) 2>/dev/null`;
}

function powerShellProbe(cli: PaneCli, output: string, version: boolean): string {
  const home = cli === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const file = `'${output.replaceAll("'", "''")}'`;
  return [
    `& { $winner = Get-Command ${cli} -ErrorAction SilentlyContinue; $probeKind = 'absent'; $probePath = ''; $probeStatus = ''; $probeVersion = ''`,
    "if ($winner) { $probeKind = 'non-file'; if ($winner.CommandType -in @('Application', 'ExternalScript')) { $probeKind = 'file'; $probePath = $winner.Path } }",
    ...(version ? [
      "if ($probeKind -eq 'file') { $previousExit = $global:LASTEXITCODE; $global:LASTEXITCODE = 0; try { "
      + "$probeVersion = $null | & $winner --version 2>$null; if ($?) { $probeStatus = [string]$global:LASTEXITCODE } else { $probeStatus = '1' } "
      + "} catch { $probeStatus = '1' } finally { $global:LASTEXITCODE = $previousExit } }",
    ] : []),
    `[IO.File]::WriteAllText(${file}, (([string[]]@($probeKind, $probePath, (Get-Location).ProviderPath, $HOME, $env:${home}, $env:Path, $env:CODEX_SQLITE_HOME, $probeStatus, ($probeVersion -join [char]10)) -join [char]0) + [char]0)) }`,
  ].join("; ");
}

function cmdProbe(cli: PaneCli, output: string, version: boolean): ProbeCommand | undefined {
  if (/["%!\r\n]/u.test(output)) return undefined;
  const home = cli === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const path = output + ".cmd";
  // /u frames cmd's internal output as UTF-16LE without changing the console code page.
  const body = [
    "@echo off", "setlocal EnableExtensions EnableDelayedExpansion",
    'set "cairn_kind=absent"', 'set "cairn_winner="', 'set "cairn_status="', 'set "errorlevel="',
    `for /f "tokens=1 delims==" %%M in ('doskey.exe /macros:cmd.exe') do if /i "%%M"=="${cli}" set "cairn_kind=non-file"`,
    'if "!cairn_kind!"=="non-file" goto frame',
    'set "cairn_dirs=!PATH:"=!"', 'if not defined NoDefaultCurrentDirectoryInExePath set "cairn_dirs=.;!cairn_dirs!"',
    'set "cairn_exts=!PATHEXT:"=!"', 'if not defined cairn_exts set "cairn_exts=.COM;.EXE;.BAT;.CMD"',
    ":nextDir",
    "if not defined cairn_dirs goto frame",
    'set "cairn_scan=!cairn_dirs!"', 'set "cairn_dirs="', 'set "cairn_dir="',
    'for /f "tokens=1* delims=;" %%D in ("!cairn_scan!") do (',
    '  set "cairn_dir=%%D"', '  set "cairn_dirs=%%E"', ")",
    "if not defined cairn_dir goto frame", 'set "cairn_remaining_exts=!cairn_exts!"',
    ":nextExt",
    "if not defined cairn_remaining_exts goto nextDir",
    'set "cairn_scan=!cairn_remaining_exts!"', 'set "cairn_remaining_exts="', 'set "cairn_extension="',
    'for /f "tokens=1* delims=;" %%E in ("!cairn_scan!") do (',
    '  set "cairn_extension=%%E"', '  set "cairn_remaining_exts=%%F"', ")",
    "if not defined cairn_extension goto nextDir",
    'if not "!cairn_extension:~0,1!"=="." goto nextExt',
    'if "!cairn_extension:~-1!"=="." goto nextExt',
    `set "cairn_candidate=!cairn_dir!\\${cli}!cairn_extension!"`,
    'if exist "!cairn_candidate!" if not exist "!cairn_candidate!\\NUL" goto winner', "goto nextExt",
    ":winner",
    'for %%W in ("!cairn_candidate!") do set "cairn_winner=%%~fW"',
    'set "cairn_kind=file"',
    ...(version ? [
      `"%ComSpec%" /d /a /v:off /s /c ""%%cairn_winner%%" --version" <nul >"${output}.stdout" 2>nul`,
      'set "cairn_status=!errorlevel!"',
    ] : []),
    ":frame",
    `> "${output}" (`,
    "  echo(!cairn_kind!", "  echo(!cairn_winner!", "  echo(!CD!", "  echo(!USERPROFILE!",
    `  echo(!${home}!`, "  echo(!PATH!", "  echo(!CODEX_SQLITE_HOME!", "  echo(!cairn_status!", "  echo(END", ")",
    "exit /b 0", "",
  ].join("\r\n");
  return { text: `"%ComSpec%" /d /u /v:off /s /c ""${path}""`, script: { path, body } };
}

export function readPaneCliProbe(shell: PaneShellFamily, cli: PaneCli, frame: string, stdout?: string): PaneCliReading | undefined {
  const fields = shell === "cmd" ? frame.split("\r\n") : frame.split("\0");
  if (shell === "cmd" && fields.at(-2) === "END") fields[fields.length - 2] = stdout ?? "";
  else if (shell === "cmd") return undefined;
  const [kind, path, cwd, home, configuredHome, shellPath, sqliteHome, status, output, end] = fields;
  if (fields.length !== 10 || end !== "") return undefined;
  if (kind === "absent" || kind === "non-file") return { kind };
  const paths = shell === "posix" ? posix : win32;
  if (kind !== "file" || !path || !cwd || !paths.isAbsolute(cwd)) return undefined;
  const executable = paths.resolve(cwd, path);
  const configured = configuredHome || (home ? paths.join(home, cli === "codex" ? ".codex" : ".claude") : "");
  const cliHome = configured ? paths.resolve(cwd, configured) : "";
  const version = readCliVersion(shell, cli, status, output);
  return { kind, path: executable, cwd, cliHome, home: home ?? "", shellPath: shellPath ?? "", sqliteHome: sqliteHome ?? "", version };
}

function readCliVersion(shell: PaneShellFamily, cli: PaneCli, status: string | undefined, output: string | undefined): VersionReading {
  const normalized = shell === "ps" ? output : output?.replace(/\r?\n$/u, "");
  const lines = normalized?.split(/\r?\n/u) ?? [];
  const grammar = cli === "codex" ? /^codex-cli (\S+)$/u : /^(\S+) \(Claude Code\)$/u;
  const match = lines.length === 1 ? grammar.exec(lines[0] ?? "")?.[1] : undefined;
  const valid = match !== undefined && (cli === "codex" ? isCodexSemVer(match) : isHarnessVersion(match));
  return status === "0" && valid ? { kind: "version", value: match }
    : { kind: status === "" ? "not-requested" : "unreadable" };
}

export async function paneCliCopyIdentity(shell: PaneShellFamily, path: string): Promise<string> {
  if (shell === "posix") return realpath(path);
  const directory = await realpath(win32.dirname(path));
  return win32.join(directory, win32.parse(path).name).toLowerCase();
}
