import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { terminalLoginPrompt } from "../src/model-gateway-install.ts";
await test("CAI-3195 an Enter typed before a gateway sign-in question does not answer it", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; return this; } });
  input.write("\n");
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const stdoutTerminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  context.after(() => {
    Object.defineProperty(process, "stdin", stdin);
    if (stdoutTerminal === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY; else Object.defineProperty(process.stdout, "isTTY", stdoutTerminal);
    input.destroy();
  });
  const asked = Promise.withResolvers<void>();
  context.mock.method(process.stdout, "write", (text: string | Uint8Array) => { if (String(text).includes("Start TeamClaude login?")) asked.resolve(); return true; });
  const pending = terminalLoginPrompt("Start TeamClaude login? [Y/n] ");
  await Promise.race([asked.promise, pending]);
  input.write("n\r");
  assert.equal(await pending, "n");
});
