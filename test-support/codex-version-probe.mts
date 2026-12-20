import { writeFileSync } from "node:fs";
import { win32 } from "node:path";

export function paneProbeFields(path: string, cwd: string, options: {
  kind?: "file" | "absent" | "non-file"; status?: string; stdout?: string; home?: string; cliHome?: string; shellPath?: string;
} = {}): string[] {
  return [options.kind ?? "file", path, cwd, options.home ?? cwd, options.cliHome ?? "", options.shellPath ?? cwd, "", options.status ?? "", options.stdout ?? "", ""];
}

export function answerCodexVersionProbe(text: unknown, version: string): boolean {
  const output = typeof text === "string" && text.includes(" --version </dev/null") ? /'([^']+)'\) 2>\/dev\/null$/u.exec(text)?.[1] : undefined;
  if (output === undefined) return false;
  writeFileSync(output, paneProbeFields("/bin/codex", "/fixture", { status: "0", stdout: "codex-cli " + version }).join("\0"));
  return true;
}

export function cmdPaneProbeOutput(text: string): string | undefined {
  return /^"%ComSpec%" \/d \/u \/v:off \/s \/c ""([^"]+)\.cmd""$/u.exec(text)?.[1];
}

export function answerWindowsCodexVersionProbe(text: unknown, version: string): boolean {
  const output = typeof text === "string" ? cmdPaneProbeOutput(text) : undefined;
  if (output === undefined) return false;
  const cwd = win32.dirname(output);
  writeFileSync(output + ".stdout", "codex-cli " + version + "\r\n");
  const fields = paneProbeFields(win32.join(cwd, "codex.cmd"), cwd, { status: "0", stdout: "END" });
  writeFileSync(output, fields.join("\r\n"), "utf16le");
  return true;
}
