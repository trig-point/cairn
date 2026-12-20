#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const argumentsList = process.argv.slice(2);
const keyIndex = argumentsList.indexOf("-i");
const knownHosts = argumentsList.find((argument) => argument.startsWith("UserKnownHostsFile="))?.slice("UserKnownHostsFile=".length);
let key = "";
try {
  key = readFileSync(argumentsList[keyIndex + 1]!, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    try { key = readFileSync(join(process.env.HOME!, ".ssh", "id_ed25519"), "utf8"); } catch { key = ""; }
  }
}
if (keyIndex === -1 || key !== "accepted-key\n" || knownHosts === undefined
  || readFileSync(knownHosts, "utf8") !== "admitted\n") {
  process.stderr.write("Permission denied (publickey).\n");
  process.exit(128);
}
const command = argumentsList.at(-1)!;
const prefix = "git-upload-pack '";
if (!command.startsWith(prefix) || !command.endsWith("'")) throw new Error("Unexpected SSH command");
const result = spawnSync("git", ["upload-pack", command.slice(prefix.length, -1)], { stdio: "inherit", windowsHide: true });
process.exit(result.status ?? 128);
