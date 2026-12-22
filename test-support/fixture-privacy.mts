import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { inspectNativeFile, quote, runScript, runWindowsServiceTool, withSharedPowerShell } from "@cairn/host-service";

export const withFixturePrivacyHelper = <Result,>(work: () => Promise<Result>) => withSharedPowerShell(work);
const roots = new Set<string>();
let swept = false;

/**
 * Temp fails the key-record ancestor check on Windows (other accounts may modify it), and the test guard points
 * LOCALAPPDATA under Temp, so these fixtures share a folder in the real profile; a killed run's leftovers go on the next run.
 */
export function profileScratchParent(): string {
  if (process.platform !== "win32") return tmpdir();
  const parent = join(userInfo().homedir, "AppData", "Local", "cairn-test-scratch");
  mkdirSync(parent, { recursive: true });
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const names = swept ? [] : readdirSync(parent);
  swept = true;
  for (const name of names) {
    try {
      const entry = lstatSync(join(parent, name), { throwIfNoEntry: false });
      if (entry !== undefined && Math.max(entry.birthtimeMs, entry.mtimeMs) < cutoff) rmSync(join(parent, name), { recursive: true, force: true });
    } catch (error) { process.emitWarning(`test scratch entry left in place: ${join(parent, name)}: ${String(error)}`); }
  }
  return parent;
}

/** The folder's 8.3 short spelling on Windows; the long one where the volume or the name has none. */
export function windowsShortPath(folder: string): string {
  return execFileSync(process.env.ComSpec!, ["/d", "/c", "for", "%I", "in", "(.)", "do", "@echo", "%~sI"], { cwd: folder, encoding: "utf8", windowsHide: true }).trim();
}

export async function makePrivateFixtureDirectory(prefix: string, parent = tmpdir()): Promise<string> {
  const root = await realpath(await mkdtemp(join(parent, prefix)));
  roots.add(root);
  try {
    await setFixturePrivacy(root, "directory", true);
    return root;
  } catch (error) {
    roots.delete(root);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** Changes only directories created by this fixture and their descendants. */
export async function setFixturePrivacy(path: string, kind: "file" | "directory", privateOnly: boolean): Promise<void> {
  assert.ok([...roots].some(root => {
    const nested = relative(root, path);
    return nested === "" || !isAbsolute(nested) && nested !== ".." && !nested.startsWith(`..${sep}`);
  }), "privacy fixture path must belong to this run");
  if (process.platform !== "win32") {
    await chmod(path, kind === "directory" ? privateOnly ? 0o700 : 0o755 : privateOnly ? 0o600 : 0o644);
    return;
  }
  const script = `$path=${quote(path)}
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.${kind === "directory" ? "DirectorySecurity" : "FileSecurity"}]::new()
$acl.SetOwner($user);$acl.SetAccessRuleProtection($true,$false)
$inherit=[Security.AccessControl.InheritanceFlags]::${kind === "directory" ? "ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit" : "None"}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl',$inherit,'None','Allow'))
${privateOnly ? "" : "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'ReadAndExecute',$inherit,'None','Allow'))"}
[IO.${kind === "directory" ? "Directory" : "File"}]::SetAccessControl($path,$acl)
Emit @{ status = 'ok' }`;
  const outcome = await runScript(runWindowsServiceTool, "fixture-privacy", script);
  if ("failure" in outcome) throw new Error(outcome.failure.message);
  assert.equal(outcome.answer.status, "ok");
  const reading = await inspectNativeFile(path, kind);
  if (reading.kind !== "read") throw new Error("fixture ACL could not be inspected");
  assert.equal(reading.owner, reading.user);
  assert.equal(reading.private, privateOnly, "the production ACL reader must agree with the fixture");
}
