import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, statfsSync, type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { FLEET_REVIEW_TOKEN_FILE_NAME } from "@cairn/contract/host-state-list";
import { openWindowsCredentialFile, windowsCredentialDirectory, windowsCredentialFile } from "./credential-windows.ts";
import { installedAdmissionDirectory } from "./review-admission/admission-host.ts";
import {
  directoryStamp, fileStamp, MAX_TOKEN_BYTES, privateCredentialDirectory, privateCredentialFile,
  verifyPrivateAccess,
} from "./seat-credential.ts";

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const invalidDirectory = "Fleet credential directory could not be verified";
const invalidStorage = "Fleet credential storage could not be verified";
const invalidSource = "Fleet credential source could not be verified";
export class UnsupportedFleetCredentialFilesystem extends Error {}

function metadata(command: string, args: string[]): string {
  return execFileSync(command, args, {
    env: { LC_ALL: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 2_000, maxBuffer: 32_768, killSignal: "SIGKILL", windowsHide: true,
  });
}

export function linuxCredentialFilesystem(filesystem: string | undefined, magic: bigint, handoff: boolean): boolean {
  return (filesystem === "ext4" && magic === 0xef53n) ||
    (handoff && filesystem === "tmpfs" && magic === 0x01021994n);
}

function verifyLinuxStorage(descriptor: number, handoff: boolean): void {
  const fdInfo = readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8");
  const mountId = /^mnt_id:\s*(\d+)$/mu.exec(fdInfo)?.[1];
  const mount = mountId && readFileSync("/proc/self/mountinfo", "utf8").split("\n")
    .find(line => line.startsWith(mountId + " "));
  const filesystem = (mount || "").split(" - ")[1]?.split(" ")[0];
  const magic = statfsSync(`/proc/self/fd/${descriptor}`, { bigint: true }).type;
  if (!filesystem) throw new Error(invalidStorage);
  if (!linuxCredentialFilesystem(filesystem, magic, handoff)) throw new UnsupportedFleetCredentialFilesystem(invalidStorage);
}

function verifyDarwinStorage(device: bigint): void {
  const disks = metadata("/sbin/mount", []).matchAll(/^(\/dev\/disk\d+(?:s\d+)*) on /gmu);
  const disk = Array.from(disks, match => match[1]!).find(path => {
    const node = lstatSync(path, { bigint: true });
    return node.isBlockDevice() && node.rdev === device;
  });
  if (!disk) throw new Error(invalidStorage);
  const info = metadata("/usr/sbin/diskutil", ["info", "-plist", disk]);
  if (!/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/u.test(info) ||
      !/<key>GlobalPermissionsEnabled<\/key>\s*<true\/>/u.test(info)) throw new Error(invalidStorage);
}

function ancestorStamp(info: BigIntStats): string {
  return [directoryStamp(info), info.uid, info.mode].join(":");
}

function trustedAncestor(info: BigIntStats): boolean {
  const uid = BigInt(process.geteuid?.() ?? -1);
  return info.isDirectory() && (info.uid === uid || info.uid === 0n) &&
    ((info.mode & 0o022n) === 0n || (info.mode & 0o1000n) !== 0n);
}

export function withFleetCredentialDirectory<Result>(
  directory: string,
  handoff: boolean,
  action: (directoryInfo: BigIntStats, recheck: () => void) => Result,
): Result {
  if (process.platform === "win32") {
    const { info } = windowsCredentialDirectory(directory);
    return action(info, () => {
      if (directoryStamp(windowsCredentialDirectory(directory).info) !== directoryStamp(info)) throw new Error(invalidDirectory);
    });
  }
  const paths = [directory];
  while (dirname(paths[0]!) !== paths[0]) paths.unshift(dirname(paths[0]!));
  const held: { path: string; descriptor: number; stamp: string }[] = [];
  try {
    const verifiedDarwinDevices = new Set<bigint>();
    for (const path of paths) {
      const descriptor = openSync(path, readFlags | constants.O_DIRECTORY);
      const entry = { path, descriptor, stamp: "" };
      held.push(entry);
      const info = fstatSync(descriptor, { bigint: true });
      const stamp = entry.stamp = ancestorStamp(info);
      if (!trustedAncestor(info) || ancestorStamp(lstatSync(path, { bigint: true })) !== stamp) {
        throw new Error(invalidDirectory);
      }
      if (path === directory) {
        if (ancestorStamp(privateCredentialDirectory(path)) !== stamp) throw new Error(invalidDirectory);
        if (process.platform === "linux") verifyLinuxStorage(descriptor, handoff);
      } else {
        verifyPrivateAccess(path, true);
      }
      if (process.platform === "darwin" && !verifiedDarwinDevices.has(info.dev)) {
        verifyDarwinStorage(info.dev);
        verifiedDarwinDevices.add(info.dev);
      }
    }
    if (process.platform !== "linux" && process.platform !== "darwin") throw new Error(invalidStorage);
    const recheck = () => {
      for (const { path, descriptor, stamp } of held) {
        verifyPrivateAccess(path, path !== directory);
        if (ancestorStamp(fstatSync(descriptor, { bigint: true })) !== stamp ||
            ancestorStamp(lstatSync(path, { bigint: true })) !== stamp) throw new Error(invalidDirectory);
      }
    };
    recheck();
    return action(fstatSync(held.at(-1)!.descriptor, { bigint: true }), recheck);
  } finally {
    for (const { descriptor } of held.reverse()) closeSync(descriptor);
  }
}

function readFleetToken(descriptor: number, expected: bigint): string {
  const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 2);
  try {
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (BigInt(length) !== expected || length === buffer.length) throw new Error(invalidSource);
    if (buffer[length - 1] === 10) length -= 1;
    // Windows editors end a line with CR LF.
    if (process.platform === "win32" && buffer[length - 1] === 13) length -= 1;
    const bytes = buffer.subarray(0, length);
    if (length === 0 || length > MAX_TOKEN_BYTES || bytes.some(byte => byte > 127) ||
        !/^[A-Za-z0-9._~+/-]+=*(?![\s\S])/u.test(bytes.toString("latin1"))) throw new Error(invalidSource);
    return bytes.toString("latin1");
  } finally {
    buffer.fill(0);
  }
}

function readWindowsFleetCredential(directory: string): string {
  return withFleetCredentialDirectory(directory, false, (_parent, recheck) => {
    const path = join(directory, FLEET_REVIEW_TOKEN_FILE_NAME);
    const { descriptor, info } = openWindowsCredentialFile(path, MAX_TOKEN_BYTES + 2);
    try {
      const token = readFleetToken(descriptor, info.size);
      if (fileStamp(windowsCredentialFile(path, descriptor, MAX_TOKEN_BYTES + 2)) !== fileStamp(info)) throw new Error(invalidSource);
      recheck();
      return token;
    } finally {
      closeSync(descriptor);
    }
  });
}

export function readFleetCredential(directory = installedAdmissionDirectory()): string {
  try {
    if (process.platform === "win32") return readWindowsFleetCredential(directory);
    return withFleetCredentialDirectory(directory, false, (parent, recheck) => {
      const path = join(directory, FLEET_REVIEW_TOKEN_FILE_NAME);
      if (!lstatSync(path, { bigint: true }).isFile()) throw new Error(invalidSource);
      const descriptor = openSync(path, readFlags);
      try {
        const info = privateCredentialFile(descriptor, MAX_TOKEN_BYTES + 1);
        const stamp = fileStamp(info);
        const verifyFile = () => {
          if (info.dev !== parent.dev || stamp !== fileStamp(privateCredentialFile(descriptor, MAX_TOKEN_BYTES + 1)) ||
              stamp !== fileStamp(lstatSync(path, { bigint: true }))) throw new Error(invalidSource);
        };
        verifyFile();
        if (process.platform === "linux") verifyLinuxStorage(descriptor, false);
        verifyPrivateAccess(path);
        recheck();
        verifyFile();
        const token = readFleetToken(descriptor, info.size);
        verifyFile();
        recheck();
        return token;
      } finally {
        closeSync(descriptor);
      }
    });
  } catch {
    throw new Error(invalidSource);
  }
}
