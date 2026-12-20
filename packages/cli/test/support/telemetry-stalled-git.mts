#!/usr/bin/env node
import { renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const root = process.env.CAIRN_TELEMETRY_PROBE_ROOT;
const socketPath = process.env.CAIRN_TELEMETRY_GIT_SOCKET;
if (!root || !socketPath) throw new Error("Missing telemetry probe paths");
if (process.platform !== "win32") process.on("SIGTERM", () => {});
const owner = connect(socketPath);
owner.once("connect", () => owner.write(`${process.pid}\n`));
owner.on("error", () => owner.destroy());
owner.once("close", () => process.exit(0));
let commands = "";
owner.on("data", (data: Buffer) => {
  commands += data.toString();
  if (commands.includes("stop\n")) { owner.end(); return; }
  if (commands.includes("registered\n")) {
    // Rename so a reader never sees a created but empty or half-written marker.
    const pending = join(root, "git-started.pending");
    writeFileSync(pending, process.platform === "win32" ? "registered" : "SIGTERM ignored");
    renameSync(pending, join(root, "git-started"));
  }
});
