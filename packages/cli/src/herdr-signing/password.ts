import { StringDecoder } from "node:string_decoder";
import type { ReadStream } from "node:tty";
import { HERDR_SIGNING_TOOL_CEILING_MS } from "@cairn/contract/config";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./mac-tools.ts";
import { SigningRefusal } from "./refusal.ts";
import { SetupCancelled } from "../setup-types.ts";

export function securityToken(value: string): string {
  const invalid = Array.from(value).some((character) => {
    const point = character.codePointAt(0);
    return point === undefined || point < 32 || point === 127 || (point >= 0xd800 && point <= 0xdfff);
  });
  if (value.length === 0 || invalid) throw new SigningRefusal("keychain-password-unavailable", "unsupported encoding/control character");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export async function readHiddenPassword(
  input: ReadStream = process.stdin,
  print: (line: string) => void = (line) => { process.stderr.write(line); },
  clock: ToolClock = SYSTEM_TOOL_CLOCK,
  options: { readonly prompt?: string; readonly signal?: AbortSignal; readonly ceilingMs?: number | null; readonly validateInput?: boolean } = {},
): Promise<Buffer> {
  if (!input.isTTY || typeof input.setRawMode !== "function") throw new SigningRefusal("keychain-password-required");
  return new Promise<Buffer>((resolve, reject) => {
    const wasRaw = input.isRaw;
    const wasFlowing = input.readableFlowing;
    const decoder = new StringDecoder("utf8");
    let password = "";
    let settled = false;
    let handle: unknown;
    const finish = (refusal?: Error): void => {
      if (settled) return;
      settled = true;
      clock.clear(handle);
      input.off("data", data);
      input.off("end", canceled);
      input.off("error", canceled);
      process.off("SIGINT", canceled);
      process.off("SIGTERM", canceled);
      options.signal?.removeEventListener("abort", canceled);
      let restoreFailed = false;
      try { input.setRawMode(wasRaw); } catch { restoreFailed = true; }
      // A never-started stdin must stop flowing so its handle cannot keep the CLI alive.
      try { if (wasFlowing === true) input.resume(); else input.pause(); } catch { restoreFailed = true; }
      try { print("\n"); } catch { restoreFailed = true; }
      const buffer = Buffer.from(password, "utf8");
      password = "";
      if (refusal !== undefined || restoreFailed) {
        buffer.fill(0);
        reject(refusal ?? new SigningRefusal("keychain-password-unavailable", "terminal restore failed"));
      } else resolve(buffer);
    };
    const canceled = (): void => finish(new SigningRefusal("keychain-password-unavailable", "cancelled input"));
    const stopInput = (character: string): void => {
      if (character === "\u0003" && options.signal !== undefined) finish(new SetupCancelled());
      else canceled();
    };
    const data = (chunk: Buffer): void => {
      const text = decoder.write(chunk);
      for (const character of text) {
        if (character === "\r" || character === "\n") {
          if (options.validateInput === false) finish();
          else if (password.length === 0) canceled();
          else { try { securityToken(password); finish(); } catch { canceled(); } }
          return;
        }
        if (character === "\u0003" || character === "\u0004" || character === "\u001b") { stopInput(character); return; }
        if (character === "\u007f" || character === "\b") password = Array.from(password).slice(0, -1).join("");
        else password += character;
        if (Buffer.byteLength(password) > 4096) { canceled(); return; }
      }
    };
    try {
      input.setRawMode(true);
      print(options.prompt ?? "Login keychain password (hidden): ");
      input.on("data", data);
      input.on("end", canceled);
      input.on("error", canceled);
      process.on("SIGINT", canceled);
      process.on("SIGTERM", canceled);
      options.signal?.addEventListener("abort", canceled, { once: true });
      // A null ceiling waits for the person until Ctrl+C or end of input.
      if (options.ceilingMs !== null) handle = clock.set(canceled, options.ceilingMs ?? HERDR_SIGNING_TOOL_CEILING_MS);
      if (options.signal?.aborted === true) canceled();
      else input.resume();
    } catch { canceled(); }
  });
}
