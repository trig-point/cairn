import { randomBytes } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { parseMachineCredential, type MachineCredential } from "@cairn/contract/fleet";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { readOptionalText } from "./host-install-config.ts";
import type { InstallContext } from "./install-types.ts";
import type { MemberInstallOptions } from "./member-install-types.ts";
import type { resolveMemberInstallPaths } from "@cairn/contract/install-config";

export type MemberPaths = ReturnType<typeof resolveMemberInstallPaths>;
export type MemberMaterials = Readonly<{
  credential?: MachineCredential;
}>;
export function contained(root: string, path: string): boolean {
  const tail = relative(root, path);
  return isAbsolute(path) && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}

export async function checkMemberPaths(paths: MemberPaths, platform: NodeJS.Platform, problems: string[]): Promise<void> {
  for (const path of [paths.home, paths.configHome, paths.stateHome]) {
    if (!contained(paths.home, path)) problems.push("member home and XDG roots must be absolute and contained in HOME");
  }
  for (const path of [paths.configPath, paths.recordPath, paths.lockPath, paths.credentialPath, paths.logDirectory, paths.herdr]) {
    if (!contained(paths.home, path)) { problems.push("member path escapes HOME"); continue; }
    await checkMemberPathAncestors(paths.home, dirname(path), problems);
  }
  // Windows has no POSIX modes; its ACLs are checked through the private-file descriptor instead.
  const modes = platform !== "win32";
  for (const path of [paths.cairnState, dirname(paths.credentialPath)]) {
    const entry = await inspectPath(path, problems);
    if (entry === undefined) continue;
    if (!entry.isDirectory()) problems.push(`${path}: secret path must be a real directory`);
    else if (modes && (entry.mode & 0o077) !== 0) {
      const mode = (entry.mode & 0o7777).toString(8).padStart(4, "0");
      const quotedPath = `'${path.replaceAll("'", "'\\''")}'`;
      problems.push(`${path}: mode ${mode}, run chmod 700 ${quotedPath}`);
    }
  }
  for (const path of memberFinalFiles(paths)) {
    const entry = await inspectPath(path, problems);
    if (entry !== undefined && (!entry.isFile() || (modes && (entry.mode & 0o777) !== 0o600))) problems.push("member file must be a regular owner-only mode 0600 file");
  }
}

export function memberFinalFiles(paths: MemberPaths): readonly string[] {
  return [paths.configPath, paths.recordPath, paths.credentialPath];
}

export async function checkMemberPathAncestors(root: string, path: string, problems: string[]): Promise<void> {
  let current = root;
  await inspectPath(current, problems);
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    const entry = await inspectPath(current, problems);
    if (entry !== undefined && !entry.isDirectory()) problems.push("member path ancestor is not a directory");
  }
}
async function inspectPath(path: string, problems: string[]) {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink() || (process.getuid !== undefined && entry.uid !== process.getuid())) problems.push("member path is symlinked or owned by another user");
    return entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push("member path is unreadable");
    return undefined;
  }
}

export async function inspectMemberMaterials(paths: MemberPaths, nodeId: string, problems: string[]): Promise<MemberMaterials> {
  const text = await readOptionalText(paths.credentialPath);
  let credential: MachineCredential | undefined;
  if (text !== undefined) {
    try {
      credential = parseMachineCredential(JSON.parse(text));
      if (credential.nodeId !== nodeId) problems.push("credential-conflict: member credential node differs");
      if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(credential.secret)) {
        problems.push("credential-unprintable: manually repair or reprovision the member credential file; if already admitted, revoke and reprovision on the original host too; member-file replacement alone does not repair host admission");
      }
    } catch { problems.push("credential-invalid: empty or malformed member credential needs manual repair; it is never rotated"); }
  }
  return { ...(credential === undefined ? {} : { credential }) };
}

export async function publishMemberMaterials(paths: MemberPaths, nodeId: string, materials: MemberMaterials, context: InstallContext & MemberInstallOptions): Promise<Readonly<{ credential: MachineCredential }>> {
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  const credential = materials.credential ?? { nodeId, secret: Buffer.from((context.random ?? (() => randomBytes(32)))()).toString("base64url") };
  if (materials.credential === undefined) {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(credential.secret)) throw new Error("credential generator failed");
    await writeConfigFileAtomically(paths.credentialPath, `${JSON.stringify(credential)}\n`, { replaceExisting: false }, context.writeOperations);
  }
  return { credential };
}
