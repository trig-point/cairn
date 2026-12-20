#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decryptInstallScreen } from "./install-screens.mts";

try {
  const [screen, keyFile, extra] = process.argv.slice(2);
  if (!screen?.endsWith(".enc") || !keyFile || extra !== undefined) throw new Error("Invalid arguments");
  const output = resolve(screen.slice(0, -4) + ".log");
  await writeFile(output, decryptInstallScreen(await readFile(screen), await readFile(keyFile)), { flag: "wx", mode: 0o600 });
  console.log(output);
} catch {
  console.error("Install screen decryption failed");
  process.exitCode = 1;
}
