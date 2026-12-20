import { win32 } from "node:path";

export function inheritedWindowsVariable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(environment).find(([key, value]) => key.toLowerCase() === name.toLowerCase() && value !== undefined)?.[1];
}

export function corpusSshCommand(keyPath: string, knownHostsPath: string, platform = process.platform, sshProgram?: string): string {
  if (platform === "win32" && (sshProgram === undefined || !win32.isAbsolute(sshProgram))) throw new Error("CORPUS_TOOL_UNAVAILABLE: ssh pin");
  if (knownHostsPath.includes('"')) throw new Error("CORPUS_KNOWN_HOSTS_UNSAFE: double quote in path");
  const shellPath = (path: string) => platform === "win32" ? path.replaceAll("\\", "/") : path;
  return [platform === "win32" ? quote(shellPath(sshProgram!)) : "ssh", "-F", "none", "-i", quote(shellPath(keyPath)), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", quote(`UserKnownHostsFile="${shellPath(knownHostsPath)}"`),
    "-o", "GlobalKnownHostsFile=none", "-o", "HostKeyAlgorithms=ssh-ed25519"].join(" ");
}

export function corpusWindowsSshProgram(environment: NodeJS.ProcessEnv): string {
  const systemRoot = inheritedWindowsVariable(environment, "SystemRoot");
  if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) throw new Error("CORPUS_TOOL_UNAVAILABLE: ssh pin");
  return win32.join(systemRoot, "System32", "OpenSSH", "ssh.exe");
}

export function isolatedGitEnvironment(
  environment: NodeJS.ProcessEnv,
  sshCommand: string | undefined,
  platform = process.platform,
  identity: Readonly<{ name: string; email: string }>,
  includeWindowsEnvironment = platform === "win32",
): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  const names = includeWindowsEnvironment ? ["PATH", "HOME", "USERPROFILE", "WINDIR", "TEMP", "TMP"] : ["PATH", "HOME"];
  for (const name of names) {
    const value = environment[name];
    if (value !== undefined) result[name] = value;
  }
  if (includeWindowsEnvironment) {
    const systemRoot = inheritedWindowsVariable(environment, "SystemRoot");
    if (systemRoot !== undefined) result.SystemRoot = systemRoot;
    const programData = inheritedWindowsVariable(environment, "ProgramData");
    if (programData !== undefined) result.ProgramData = programData;
  }
  return { ...result, LC_ALL: "C", GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
    ...(sshCommand === undefined ? {} : { GIT_SSH_COMMAND: sshCommand }) };
}

function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
