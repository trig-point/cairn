import { spawn } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const LISTENER_UNCONFIRMED_EXIT = 120;
/** The guard sent nothing for a reason other than the owner check, such as an unreachable gateway. */
export const LISTENER_NOT_SENT_EXIT = 121;
export const LISTENER_CLOSED_EXIT = 122;
export const OWNER_CEILING_MS = 10_000;
const POLL_MS = 25;
const MAX_LSOF_BYTES = 64 * 1024;

export function parseOwnerCeilingMs(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return undefined;
  const milliseconds = Number(value);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

export interface Connection {
  readonly host: string;
  readonly port: number;
  readonly localPort: number;
}

/** The uids of every process lsof shows holding the accepted end of `connection`, excluding `self`. */
export function lsofAcceptedOwners(output: string, connection: Connection, self: number): number[] | undefined {
  const host = isIPv4(connection.host) ? connection.host : `[${connection.host}]`;
  const accepted = `${host}:${connection.port}->${host}:${connection.localPort}`;
  const owners: number[] = [];
  let pid: number | undefined;
  let uid: number | undefined;
  for (const line of output.split("\n")) {
    const field = line.slice(1);
    if (line.startsWith("p")) { pid = Number(field); uid = undefined; }
    else if (line.startsWith("u")) uid = Number(field);
    else if (line.startsWith("n") && field === accepted && pid !== self) {
      if (!Number.isSafeInteger(pid) || uid === undefined || !Number.isSafeInteger(uid)) return undefined;
      owners.push(uid);
    }
  }
  return owners;
}

// /proc prints each 32-bit word of an address in host byte order; only loopback passes the route check.
function procAddresses(host: string, port: number): string[] {
  const hexPort = ":" + port.toString(16).toUpperCase().padStart(4, "0");
  if (host === "::1") return ["00000000000000000000000001000000" + hexPort];
  if (!isIPv4(host)) throw new Error("Unsupported loopback address");
  const word = host.split(".").reverse().map(octet => Number(octet).toString(16).toUpperCase().padStart(2, "0")).join("");
  return [word + hexPort, "0000000000000000FFFF0000" + word + hexPort];
}

export interface AcceptedRow {
  readonly uid: number;
  readonly inode: string;
}

/**
 * The /proc/net row for the accepted end of `connection`: null until the listener accepts it (inode 0,
 * with a uid of 0 or the listener's, depending on the kernel), undefined when the rows are ambiguous or malformed.
 */
export function procAcceptedRow(table: string, connection: Connection): AcceptedRow | null | undefined {
  const locals = procAddresses(connection.host, connection.port);
  const remotes = procAddresses(connection.host, connection.localPort);
  const rows = table.split("\n").map(row => row.trim().split(/\s+/u))
    .filter(columns => locals.includes(columns[1] ?? "") && remotes.includes(columns[2] ?? "") && columns[3] === "01");
  if (rows.length > 1) return undefined;
  const [row] = rows;
  if (row === undefined || row[9] === "0") return null;
  const [uid, inode] = [row[7] ?? "", row[9] ?? ""];
  return /^\d+$/u.test(uid) && /^\d+$/u.test(inode) && Number.isSafeInteger(Number(uid)) ? { uid: Number(uid), inode } : undefined;
}

/**
 * Effective uids of the processes other than `self` that hold `inode`, among those whose descriptors
 * this account may read; undefined when a live holder's uid cannot be read. A holder reaped mid-scan
 * is not counted.
 */
export function procHolders(inode: string, self: number, root = "/proc"): number[] | undefined {
  const target = `socket:[${inode}]`;
  const link = (path: string) => { try { return readlinkSync(path); } catch { return ""; } };
  const holders: number[] = [];
  for (const pid of readdirSync(root)) {
    if (!/^\d+$/u.test(pid) || Number(pid) === self) continue;
    let descriptors: string[];
    // Another account's descriptors are unreadable, so its processes never count as holders.
    try { descriptors = readdirSync(join(root, pid, "fd")); } catch { continue; }
    if (!descriptors.some(fd => link(join(root, pid, "fd", fd)) === target)) continue;
    let status: string;
    try { status = readFileSync(join(root, pid, "status"), "utf8"); }
    catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      // A child forked from the listener, reaped between the fd scan and the status read.
      if (code === "ENOENT" || code === "ESRCH") continue;
      return undefined;
    }
    const uid = /^Uid:\s+\d+\s+(\d+)\s/mu.exec(status)?.[1];
    if (uid === undefined) return undefined;
    holders.push(Number(uid));
  }
  return holders;
}

/** Linux owners: a row accepted by another account is final; this account's row counts once a holder is visible. */
export function procOwners(row: AcceptedRow, account: number, holders: () => readonly number[] | undefined): number[] | undefined {
  if (row.uid !== account) return [row.uid];
  const visible = holders();
  return visible === undefined ? undefined : visible.length > 0 ? [row.uid, ...visible] : [];
}

function procTables(connection: Connection): string {
  return ["/proc/net/tcp", "/proc/net/tcp6"].map(path => {
    try { return readFileSync(path, "utf8"); }
    catch (error) {
      // A host built without IPv6 has no tcp6 table, which an IPv4 route does not need.
      if (path.endsWith("6") && isIPv4(connection.host) && (error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }).join("\n");
}

function lsofOutput(connection: Connection, timeoutMs: number): Promise<string | undefined> {
  const host = isIPv4(connection.host) ? connection.host : `[${connection.host}]`;
  return new Promise(resolve => {
    // Slot 3's pipe replaces the inherited header descriptor; slot 4 holds the consumer's stdout so its drain waits for lsof.
    const child = spawn("/usr/sbin/lsof", ["-nP", "-w", `-iTCP@${host}:${connection.localPort}`, "-Fpun"], {
      env: { LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore", "pipe", 1], timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= MAX_LSOF_BYTES) chunks.push(chunk); });
    child.once("error", () => resolve(undefined));
    // Exit 1 with no output means nothing matched yet; with output it is a failed listing.
    child.once("close", code => resolve(code === 0 && size <= MAX_LSOF_BYTES ? Buffer.concat(chunks).toString("utf8")
      : code === 1 && size === 0 ? "" : undefined));
  });
}

/** Uids holding the accepted end of `connection`, other than this process: empty while none is visible yet. */
async function acceptedOwnersOnce(connection: Connection, account: number, remainingMs: number): Promise<number[] | undefined> {
  if (process.platform === "linux") {
    const row = procAcceptedRow(procTables(connection), connection);
    if (!row) return row === null ? [] : undefined;
    return procOwners(row, account, () => procHolders(row.inode, process.pid));
  }
  if (process.platform !== "darwin") return undefined;
  const output = await lsofOutput(connection, remainingMs);
  return output === undefined ? undefined : lsofAcceptedOwners(output, connection, process.pid);
}

/**
 * Confirms that a process of `account` other than this one holds the accepted end of this exact
 * connection, and that no holder visible to this account belongs to anyone else. Another account's
 * process is invisible to an unprivileged reader, so its connection is never confirmed.
 */
export async function confirmAcceptedOwner<Owner = number>(
  connection: Connection, account: Owner, stillOpen: () => boolean, ownerCeilingMs: number,
  readOwners: (connection: Connection, account: Owner, remainingMs: number) => Promise<Owner[] | undefined> =
    acceptedOwnersOnce as unknown as (connection: Connection, account: Owner, remainingMs: number) => Promise<Owner[] | undefined>, now = () => performance.now(), pause = () => delay(POLL_MS),
): Promise<boolean> {
  const deadline = now() + ownerCeilingMs;
  for (;;) {
    const owners = await readOwners(connection, account, Math.max(1, Math.ceil(deadline - now()))).catch(() => undefined);
    // The ceiling bounds the whole check, so a reading that lands after it does not count.
    if (owners === undefined || !stillOpen() || now() > deadline) return false;
    if (owners.length > 0) return owners.every(owner => owner === account);
    await pause();
    if (now() >= deadline) return false;
  }
}
