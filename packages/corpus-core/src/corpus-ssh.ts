export type CorpusSshIdentity = Readonly<{ sshProgram: string; keyPath: string; knownHostsPath: string }>;

function quoteShell(value: string): string {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) throw new Error("job-invalid");
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function corpusSshCommand(identity: CorpusSshIdentity, emptyConfig: string, platform: NodeJS.Platform = process.platform): string {
  const toShellPath = (path: string) => platform === "win32" ? path.replaceAll("\\", "/") : path;
  return [quoteShell(toShellPath(identity.sshProgram)), "-F", quoteShell(toShellPath(emptyConfig)), "-i", quoteShell(toShellPath(identity.keyPath)),
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=15", "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "-o", quoteShell(`UserKnownHostsFile=${toShellPath(identity.knownHostsPath)}`), "-o", quoteShell(`GlobalKnownHostsFile=${toShellPath(emptyConfig)}`)].join(" ");
}
