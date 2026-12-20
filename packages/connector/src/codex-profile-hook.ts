import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CODEX_PROFILE_HANDLER_ARGUMENT } from "./codex-profile-canary.ts";

export const CODEX_PROFILE_HANDLER = "deny-profile-canary";
export const CODEX_PROFILE_SNAPSHOT_KEY = /^[a-f0-9]{64}\.[a-f0-9]{64}$/u;
export const CODEX_PROFILE_DISPATCHER = fileURLToPath(import.meta.url);
const sourceRuntime = CODEX_PROFILE_DISPATCHER.endsWith(".ts");
export const CODEX_PROFILE_HANDLER_FILE = sourceRuntime ? "required-handler.mts" : "required-handler.mjs";

function checkedFile(path: string, sha256: unknown): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o444) === 0 || info.size > 262_144) throw new Error("Invalid hook file");
    bytes = readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Hook file changed");
  return bytes;
}

function dispatch(root: string): void {
  const snapshot = readlinkSync(join(root, "current"));
  const key = basename(snapshot);
  if (dirname(snapshot) !== root || !CODEX_PROFILE_SNAPSHOT_KEY.test(key)) throw new Error("Invalid Codex snapshot");
  const planText = checkedFile(join(snapshot, "dispatch.json"), key.split(".")[1]).toString("utf8");
  const plan = JSON.parse(planText) as { handler?: unknown; digest?: unknown; entry?: unknown; entryDigest?: unknown };
  if (plan.handler === null) return;
  if (plan.handler !== CODEX_PROFILE_HANDLER || typeof plan.entry !== "string"
    || !/^hooks\/[a-z0-9][a-z0-9-]*\.json$/u.test(plan.entry)) throw new Error("Unsupported hook definition");
  const entry = checkedFile(join(snapshot, plan.entry), plan.entryDigest);
  if (entry.toString("utf8") !== JSON.stringify({ handler: CODEX_PROFILE_HANDLER }) + "\n") throw new Error("Hook definition changed");
  const handler = join(snapshot, CODEX_PROFILE_HANDLER_FILE);
  const source = checkedFile(handler, plan.digest).toString("utf8");
  const payload = readFileSync(0);
  if (payload.length > 262_144) throw new Error("Hook input too large");
  const inputType = sourceRuntime ? "module-typescript" : "module";
  const result = execFileSync(process.execPath, [`--input-type=${inputType}`, "--eval", source, "--", CODEX_PROFILE_HANDLER_ARGUMENT], {
    input: payload, encoding: "utf8", timeout: 3000, maxBuffer: 4096, windowsHide: true,
  });
  if (result !== "allow\n") throw new Error("Required hook refused the action");
}

export function runCodexProfileHook(root: string | undefined): void {
  try {
    if (root === undefined) throw new Error("Missing hook configuration");
    dispatch(root);
  } catch {
    process.exitCode = 1;
  }
}
