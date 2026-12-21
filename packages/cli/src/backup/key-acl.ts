import { runScriptInvocation, systemPowerShell } from "@cairn/host-service";
import { execFile, spawn, type ExecFileException } from "node:child_process";
import { ACCESS_ALLOWED_ACE_TYPE, keyDescriptorInvocation, readKeyDescriptor, type AccessEntry, type KeyDescriptor, type KeyDescriptorReading } from "@cairn/host-service";
import { firstLine, isolatedGitEnvironment } from "./git.ts";

const SYSTEM_SID = "S-1-5-18";
const DESCRIPTOR_READ_CEILING_MILLISECONDS = 60_000;
const ADMINISTRATORS_SID = "S-1-5-32-544";
/** FILE_READ_DATA, GENERIC_ALL and GENERIC_READ: any one of them lets an allow entry read the key's bytes. */
const READ_DATA_BITS = [0x1, 0x1000_0000, 0x8000_0000] as const;
const readsData = (mask: number): boolean => READ_DATA_BITS.some((bit) => (mask & bit) !== 0);
/** FILE_GENERIC_READ, what a read open asks for; GENERIC_READ or GENERIC_ALL grant all of it. */
const FILE_GENERIC_READ = 0x12_0089;
const coversGenericRead = (mask: number): boolean => (mask & (0x8000_0000 | 0x1000_0000)) !== 0 || (mask & FILE_GENERIC_READ) === FILE_GENERIC_READ;
const INHERITED_ACE = 0x10;
/** Object, container and no-propagate inheritance, and INHERITED_ACE: none of them prevents the entry from applying to the key. */
const PLAIN_FLAGS = 0x01 | 0x02 | 0x04 | INHERITED_ACE;
const isPlainAllow = (entry: AccessEntry): boolean => entry.type === ACCESS_ALLOWED_ACE_TYPE && (entry.flags & ~PLAIN_FLAGS) === 0;
const inherited = (entry: AccessEntry): boolean => (entry.flags & INHERITED_ACE) !== 0;
const hex = (value: number): string => `0x${value.toString(16)}`;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE = 0x11;
/** Medium integrity, the level of the job's Limited task; a label above it keeps that task from reading. */
const MEDIUM_INTEGRITY_RID = 8192;
const integrityRid = (sid: string): number | undefined => {
  const rid = /^S-1-16-(\d+)$/u.exec(sid)?.[1];
  return rid === undefined ? undefined : Number(rid);
};

/** Whether the key loads with an empty passphrase through the ssh-keygen that Git's ssh uses; `detail` is its first error line. */
export type KeyLoad = Readonly<{ loads: true }> | Readonly<{ loads: false; detail: string }>;

const ownerOnly = (keyPath: string, user: string): string => `icacls "${keyPath}" /inheritance:r /grant:r "*${user}:F"`;

/**
 * CAI-2142: accepts only plain unconditional allows, the one entry shape whose effect on the job's
 * Limited task is exact; with nothing else present, that task can read what this user's allow entries grant.
 */
export function judgeKeyDescriptor(keyPath: string, reading: KeyDescriptorReading): string | undefined {
  if (reading.kind === "not-regular") {
    return `ssh-key-not-regular "${keyPath}" is a ${reading.what}; repair: put the key file itself at that path (not a link or directory), then run init again`;
  }
  if (reading.kind === "unreadable") {
    return `ssh-key-acl-unreadable ${reading.message}; repair: in an elevated shell, takeown /f "${keyPath}" and icacls "${keyPath}" /setintegritylevel M, then run init again`;
  }
  const descriptor = reading.descriptor;
  const reset = `icacls "${keyPath}" /reset, then ${ownerOnly(keyPath, descriptor.user)}`;
  if (!descriptor.daclPresent) return `ssh-key-acl-missing "${keyPath}" has no access control list; repair: ${reset}`;
  if (descriptor.daclNull) return `ssh-key-acl-null "${keyPath}" has a null access control list, which grants everyone access; repair: ${reset}`;
  if (descriptor.owner !== descriptor.user) return `ssh-key-owner ${descriptor.owner || "(none)"} owns "${keyPath}", not this user; repair: takeown /f "${keyPath}"`;
  return judgeLabel(keyPath, descriptor.label) ?? judgeEntries(keyPath, descriptor, reset);
}

/** No label, or one plain mandatory label at or below medium integrity; anything else is not proven readable. */
function judgeLabel(keyPath: string, label: readonly AccessEntry[]): string | undefined {
  const [only] = label;
  if (only === undefined) return undefined;
  const rid = integrityRid(only.sid);
  const plain = only.type === SYSTEM_MANDATORY_LABEL_ACE_TYPE && (only.flags & ~PLAIN_FLAGS) === 0;
  if (label.length === 1 && plain && rid !== undefined && rid <= MEDIUM_INTEGRITY_RID) return undefined;
  const named = label.map((entry) => `ACE type ${hex(entry.type)}, flags ${hex(entry.flags)}, ${entry.sid || "no SID"}, policy ${hex(entry.mask)}`).join("; ");
  return `ssh-key-acl-unproven mandatory label on "${keyPath}" (${named}) is not one label at or below medium integrity, so the key is not proven readable for the job's task; repair: in an elevated shell, icacls "${keyPath}" /setintegritylevel M`;
}

/** The entry rules, in order: every entry a plain allow, only the permitted SIDs, then this user's read set. */
function judgeEntries(keyPath: string, descriptor: KeyDescriptor, reset: string): string | undefined {
  const { entries, user } = descriptor;
  const unproven = entries.findIndex((entry) => !isPlainAllow(entry));
  const shape = entries[unproven];
  if (shape !== undefined) {
    const named = `ACE type ${hex(shape.type)}, flags ${hex(shape.flags)}${shape.sid === "" ? "" : `, ${shape.sid}`}`;
    const repair = inherited(shape) ? ownerOnly(keyPath, user) : reset;
    return `ssh-key-acl-unproven entry ${String(unproven + 1)} on "${keyPath}" (${named}) is not a plain allow that applies to the key, so the key is not proven readable for the job's task; repair: ${repair}`;
  }
  const allowed = new Set([user, SYSTEM_SID, ADMINISTRATORS_SID]);
  const grant = entries.find((entry) => !allowed.has(entry.sid));
  if (grant !== undefined) {
    const repair = inherited(grant) ? ownerOnly(keyPath, user) : `icacls "${keyPath}" /remove:g "*${grant.sid}"`;
    return `ssh-key-acl-grant ${grant.sid} has an allow entry on "${keyPath}"${inherited(grant) ? " by inheritance" : ""}; repair: ${repair}`;
  }
  const userEntries = entries.filter((entry) => entry.sid === user);
  if (!userEntries.some((entry) => readsData(entry.mask))) {
    return `ssh-key-acl-no-user-read no entry lets this user read "${keyPath}"; repair: ${ownerOnly(keyPath, user)}`;
  }
  const userMask = userEntries.reduce((mask, entry) => mask | entry.mask, 0) >>> 0;
  if (!coversGenericRead(userMask)) {
    const held = `${hex(userMask)} of ${hex(FILE_GENERIC_READ)}`;
    return `ssh-key-unusable "${keyPath}" grants this user only part of what a read open asks for (${held}), and the job's task cannot take the rest from Administrators; repair: icacls "${keyPath}" /grant:r "*${user}:R", then run init again`;
  }
  return undefined;
}

/** Names why a key whose descriptor passed still does not open or load: a passphrase, or else it needs diagnosis. */
function judgeKeyLoad(keyPath: string, load: KeyLoad): string | undefined {
  if (load.loads) return undefined;
  const refusal = `ssh-key-unusable "${keyPath}" does not load with an empty passphrase (${load.detail})`;
  if (/passphrase/iu.test(load.detail)) {
    return `${refusal}; the key needs a passphrase and the job has no agent; repair: point init at a key without a passphrase (or remove it with ssh-keygen -p), then run init again`;
  }
  return `${refusal}; the key needs diagnosis: its access control list passes every check here, so run ssh-keygen -y -f on it to see why it does not load`;
}

/** The whole Windows key gate: the descriptor, then an open for read, then the ssh-keygen load. */
export async function judgeWindowsKey(keyPath: string, reading: KeyDescriptorReading, keyLoads: (keyPath: string) => Promise<KeyLoad>): Promise<string | undefined> {
  const refusal = judgeKeyDescriptor(keyPath, reading);
  if (refusal !== undefined || reading.kind !== "read") return refusal;
  const { descriptor } = reading;
  if (!descriptor.readable) return judgeKeyLoad(keyPath, { loads: false, detail: `this user cannot open it for read: ${descriptor.openFailure}` });
  return judgeKeyLoad(keyPath, await keyLoads(keyPath));
}

/**
 * Runs Git's own ssh-keygen through Git's shell, the ssh-keygen family Git's ssh uses, under the
 * job's isolated git environment. Git's MSYS ssh enforces no key permissions (the Windows host probe), so
 * this proves only readability and the empty passphrase; `judgeKeyDescriptor` is the permission gate.
 */
export function gitShellKeyLoads(environment: NodeJS.ProcessEnv): (keyPath: string) => Promise<KeyLoad> {
  return (keyPath) =>
    new Promise((settle) => {
      const child = spawn("git", ["-c", 'alias.cairnkeyload=!f() { ssh-keygen -y -P "" -f "$1" >/dev/null; }; f', "cairnkeyload", keyPath], {
        env: isolatedGitEnvironment(environment, undefined),
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      const stderr: Buffer[] = [];
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", (error) => settle({ loads: false, detail: `could not run git: ${error.message}` }));
      child.on("close", (code) => {
        const detail = firstLine(Buffer.concat(stderr).toString("utf8"));
        settle(code === 0 ? { loads: true } : { loads: false, detail: detail === "" ? `ssh-keygen exited ${String(code)}` : detail });
      });
    });
}

/** Runs the descriptor script; defaults to `execFile` under the read ceiling. */
type DescriptorProcess = (
  executable: string,
  argumentList: readonly string[],
  finished: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

const runDescriptorProcess: DescriptorProcess = (executable, argumentList, finished) => {
  let program: string;
  try { program = executable === "powershell.exe" ? systemPowerShell() : executable; }
  catch (error) { finished(Object.assign(new Error("PowerShell not started"), { code: 1 }), "", error instanceof Error ? error.message : String(error)); return; }
  execFile(program, [...argumentList], { encoding: "utf8", windowsHide: true, timeout: DESCRIPTOR_READ_CEILING_MILLISECONDS }, finished);
};

// Keep process errors short enough that the refusal's repair remains visible.
function exitCause(error: ExecFileException): string {
  const exit = typeof error.code === "number" ? `exit code ${String(error.code)}` : error.signal ? `signal ${error.signal}` : "no exit code";
  return typeof error.code === "string" ? `${exit}, error ${error.code}` : exit;
}

/** Reads the key's owner, DACL and label through PowerShell, never its contents; any failure is `unreadable`. */
export function readWindowsKeyDescriptor(keyPath: string, runProcess: DescriptorProcess = runDescriptorProcess): Promise<KeyDescriptorReading> {
  const invocation = keyDescriptorInvocation(keyPath);
  if ("failure" in invocation) return Promise.resolve({ kind: "unreadable", message: invocation.failure.message });
  return runScriptInvocation(invocation, (executable, argumentList) => new Promise((settle) => {
    runProcess(executable, argumentList, (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      settle({ exitCode, stdout, stderr: error !== null && stderr === "" ? exitCause(error) : stderr });
    });
  })).then(readKeyDescriptor);
}
