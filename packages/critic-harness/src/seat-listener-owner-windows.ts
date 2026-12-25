import { execFile } from "node:child_process";
import { closeSync, lstatSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, join } from "node:path";
import { openWindowsCredentialFile } from "./credential-windows.ts";
import { fileStamp, readCredentialReceipt } from "./seat-credential.ts";
import type { Connection } from "./seat-listener-owner.ts";

/** netstat takes about 40 ms and tasklist 200 ms when idle; the margin covers a loaded machine. */
export const WINDOWS_OWNER_CEILING_MS = 15_000;
const MAX_TOOL_BYTES = 4 * 1024 * 1024;
const TASKLIST_COLUMNS = 9;

/**
 * The PID on the listener's end of exactly `connection` in `netstat -ano` output: null until a row appears,
 * undefined when the rows are ambiguous or name no process other than `self`.
 */
export function netstatAcceptedPid(output: string, connection: Connection, self: number): number | null | undefined {
  const host = isIPv4(connection.host) ? connection.host : `[${connection.host}]`;
  const rows = output.split("\n").map(line => line.trim().split(/\s+/u)).filter(columns => columns[0] === "TCP" &&
    columns[1] === `${host}:${connection.port}` && columns[2] === `${host}:${connection.localPort}` && columns[3] === "ESTABLISHED");
  if (rows.length === 0) return null;
  const [row] = rows;
  if (rows.length > 1 || row!.length !== 5 || !/^[1-9]\d*$/u.test(row![4]!)) return undefined;
  const pid = Number(row![4]);
  return pid === self ? undefined : pid;
}

function csvFields(line: string): string[] | undefined {
  const fields: string[] = [];
  const field = /"((?:[^"]|"")*)"(,|$)/uy;
  for (let match = field.exec(line); match; match = field.exec(line)) {
    fields.push(match[1]!.replaceAll('""', '"'));
    if (match[2] === "") return fields;
  }
  return undefined;
}

/** The DOMAIN\user that `tasklist /V /FO CSV /NH` gives for `pid`, lower-cased; undefined for any other answer. */
export function tasklistUser(output: string, pid: number): string | undefined {
  const lines = output.split(/\r?\n/u).filter(line => line !== "");
  if (lines.length !== 1) return undefined;
  const fields = csvFields(lines[0]!);
  if (fields?.length !== TASKLIST_COLUMNS || fields[1] !== String(pid)) return undefined;
  const user = fields[6]!;
  // Only ASCII is folded: the bytes are in the console code page, where folding the rest could merge two names.
  return /^[^\\]+\\[^\\]+$/u.test(user) ? user.replace(/[A-Z]/gu, letter => letter.toLowerCase()) : undefined;
}

function systemTool(directory: string, name: string, args: string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(join(directory, name), args, {
      env: { SystemRoot: dirname(directory) }, encoding: "latin1", maxBuffer: MAX_TOOL_BYTES, timeout: timeoutMs,
      killSignal: "SIGKILL", windowsHide: true,
    }, (error, stdout) => resolve(error ? undefined : stdout));
  });
}

export async function windowsProcessUser(directory: string, pid: number, timeoutMs: number,
  run = systemTool): Promise<string | undefined> {
  const output = await run(directory, "tasklist" + ".exe", ["/V", "/FO", "CSV", "/NH", "/FI", `PID eq ${pid}`], timeoutMs);
  return output === undefined ? undefined : tasklistUser(output, pid);
}

/** A reader for `confirmAcceptedOwner`: the one user holding the accepted end, seen in the same row before and after. */
export function windowsOwnerReader(directory: string, self = process.pid, run = systemTool) {
  return async (connection: Connection, _account: string, remainingMs: number): Promise<string[] | undefined> => {
    const deadline = performance.now() + remainingMs;
    const left = () => Math.max(1, Math.ceil(deadline - performance.now()));
    const table = async () => {
      const output = await run(directory, "netstat" + ".exe",
        ["-ano", "-p", isIPv4(connection.host) ? "TCP" : "TCPv6"], left());
      return output === undefined ? undefined : netstatAcceptedPid(output, connection, self);
    };
    const pid = await table();
    if (pid === null) return [];
    if (pid === undefined) return undefined;
    const user = await windowsProcessUser(directory, pid, left(), run);
    // The PID could have been reused between the two listings unless the same row still names it.
    return user === undefined || await table() !== pid ? undefined : [user];
  };
}

/** Whether the header file at `header` still carries the receipt `identity` and that receipt is unexpired. */
export function windowsReceiptCurrent(header: string, identity: string, now = Date.now()): boolean {
  try {
    const receipt = readCredentialReceipt(dirname(header));
    const { descriptor, info } = openWindowsCredentialFile(header, Number.MAX_SAFE_INTEGER);
    closeSync(descriptor);
    return JSON.stringify(receipt) === identity && now >= receipt.issuedAt && now < receipt.expiresAt &&
      fileStamp(info) === receipt.header && fileStamp(lstatSync(header, { bigint: true })) === receipt.header;
  } catch (error) {
    process.emitWarning(String(error));
    return false;
  }
}
