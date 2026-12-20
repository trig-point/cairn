import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";

type AuthFileReading =
  | Readonly<{ kind: "read"; private: boolean; reparse: boolean }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

type AuthFileInspector = (path: string, kind: "file") => Promise<AuthFileReading>;

export class CorpusAuthFileFailure extends Error {
  public constructor(public readonly reason: "key-unsafe" | "known-hosts-invalid", public readonly detail?: string) {
    super(reason);
    this.name = "CorpusAuthFileFailure";
  }
}

export async function validateCorpusAuthFile(
  path: string, role: "key" | "known-hosts", inspect: AuthFileInspector, platform: NodeJS.Platform = process.platform,
): Promise<void> {
  function refuse(detail: string): never {
    throw new CorpusAuthFileFailure(role === "key" ? "key-unsafe" : "known-hosts-invalid", detail);
  }
  const name = role === "key" ? "SSH key" : "known_hosts";
  if (!isAbsolute(path)) refuse(`${name} path is not absolute`);
  const reading = await inspect(path, "file");
  if (reading.kind !== "read") {
    if (reading.reason === "POSIX_REPARSE_POINT") refuse(`${name} is a reparse point`);
    refuse(role === "key" ? "SSH key is unreadable or not a regular file" : `known_hosts check failed: ${reading.reason}`);
  }
  if (reading.reparse || !reading.private) refuse(`${name} is not private`);
  const metadata = await lstat(path).catch(() => undefined);
  if (metadata === undefined || !metadata.isFile()) refuse(`${name} is not a regular file`);
  if (role === "key" && platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    refuse("SSH key has group or other permission bits");
  }
}
