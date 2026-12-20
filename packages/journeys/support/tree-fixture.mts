#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--leaf")) {
  process.on("SIGTERM", () => undefined);
  const { createServer } = await import("node:net");
  createServer().listen(0, "127.0.0.1");
} else {
  const home = mkdtempSync(join(process.env.HOME!, "leaf-"));
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--leaf"], { env: { CAIRN_JOURNEY_RUN: process.env.CAIRN_JOURNEY_RUN, HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s") }, stdio: "ignore", detached: true, windowsHide: true });
  child.once("spawn", () => process.send?.({ leaf: child.pid }));
  process.once("message", () => { child.unref(); process.disconnect(); });
}
