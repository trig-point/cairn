import { win32 } from "node:path";
import { MAX_FRAME_BYTES } from "./windows-atomic-frame.ts";

const MAX_PAYLOAD = MAX_FRAME_BYTES - 30;
const REQUEST_HEADER_BYTES = 12;
const MAX_ID = (1n << 64n) - 1n;
function budget(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 180_000) throw new Error("request budget is out of range");
}
function identifier(value: bigint): void {
  if (value < 1n || value > MAX_ID) throw new Error("request id is out of range");
}
function payload(size: number): Buffer {
  if (size > MAX_PAYLOAD) throw new Error("request is over its limit");
  return Buffer.alloc(size);
}
export function launchPayload(source: string, requestBudget?: number): Buffer {
  if (requestBudget !== undefined) budget(requestBudget);
  const result = payload(5 + Buffer.byteLength(source, "utf8"));
  result[0] = requestBudget === undefined ? 0 : 1;
  result.writeUInt32LE(requestBudget ?? 0, 1);
  result.write(source, 5, "utf8");
  return result;
}
function quoteWindowsToolArgument(argument: string): string {
  if (argument.includes("\0")) throw new Error("Tool argument contains NUL");
  if (argument !== "" && !/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") { backslashes += 1; continue; }
    quoted += "\\".repeat(character === '"' ? backslashes * 2 + 1 : backslashes) + character;
    backslashes = 0;
  }
  return quoted + "\\".repeat(backslashes * 2) + '"';
}

export function windowsToolCommandLine(program: string, argumentsList: readonly string[]): string {
  if (!win32.isAbsolute(program) || win32.extname(program).toLowerCase() !== ".exe") throw new Error("Tool must be an absolute console executable");
  const command = [program, ...argumentsList].map(quoteWindowsToolArgument).join(" ");
  if (command.length >= 32_000) throw new Error("Tool command line exceeds Windows limit");
  return command;
}

export type AtomicTarget = Readonly<{ executable: string; args: readonly string[]; cwd: string }>;

export function targetLaunchPayload(target: AtomicTarget): Buffer {
  const { executable, args, cwd } = target;
  const fullyQualified = (path: string): boolean => /^(?:[a-z]:[\\/]|\\\\)/iu.test(path) && !path.includes("\0");
  if (!fullyQualified(cwd) || !fullyQualified(executable)) throw new Error("Invalid Windows target path");
  const fields = [executable, windowsToolCommandLine(executable, args), cwd].join("\0");
  const result = payload(5 + Buffer.byteLength(fields, "utf8"));
  result[0] = 2;
  result.write(fields, 5, "utf8");
  return result;
}

export function requestPayload(id: bigint, requestBudget: number, bytes: Buffer, completedId?: bigint): Buffer {
  identifier(id); budget(requestBudget);
  if (completedId !== undefined) identifier(completedId);
  const offset = completedId === undefined ? 0 : 8;
  const result = payload(offset + REQUEST_HEADER_BYTES + bytes.byteLength);
  if (completedId !== undefined) result.writeBigUInt64LE(completedId);
  result.writeBigUInt64LE(id, offset); result.writeUInt32LE(requestBudget, offset + 8);
  bytes.copy(result, offset + REQUEST_HEADER_BYTES);
  return result;
}
