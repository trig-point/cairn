#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fetchJoinDestination, parseMachineCredential, type HostJoinDestination, type JoinDetailsFetch } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";

/** A member's bootstrap rerun keeps its config and credential byte for byte, still naming its own node. */
export function requireUnchangedMemberIdentity(before: { config: Buffer; credential: Buffer }, after: typeof before, nodeId: string, member: string): void {
  if (!before.config.equals(after.config) || !before.credential.equals(after.credential)
    || parseMachineCredential(JSON.parse(after.credential.toString())).nodeId !== nodeId) throw new Error(`${member} member reinstall changed config or credential`);
}

/** How long the member keeps rerunning setup while it waits to be admitted. */
export const MEMBER_APPROVAL_CEILING_MS = 3_600_000;
/** The member may first queue behind the other guest leg on its runner. */
export const HOST_APPROVAL_CEILING_MS = 7_200_000;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const JOIN_LINE = "On each member, run the install script with --join ";
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;

/** The uplink hostname host setup prints last for members to join with. */
export function hostJoinAddress(setupOutput: string): string {
  const line = setupOutput.split(/\r?\n/u).filter(text => text.includes(JOIN_LINE)).at(-1);
  const address = line?.slice(line.indexOf(JOIN_LINE) + JOIN_LINE.length).trim().toLowerCase();
  if (address === undefined || !HOSTNAME.test(address)) throw new Error("Host setup did not print a join address");
  return address;
}

/** The destination member setup fetches for that address, read the same way so the answers match it. */
export async function memberJoinDestination(address: string, fetcher?: JoinDetailsFetch): Promise<HostJoinDestination> {
  const destination = await fetchJoinDestination(address, fetcher === undefined ? {} : { fetch: fetcher });
  if (destination === undefined) throw new Error("The join address is not a host address");
  return destination;
}

/** Setup refuses answers whose destination differs from the join, so the destination is carried unchanged. */
export function memberAnswers(destination: Record<string, unknown>, agents: ("claude" | "codex")[], nodeId: string) {
  if (!NODE_ID.test(nodeId) || nodeId === destination.hostNodeId || agents.length === 0 || agents.some(kind => !["claude", "codex"].includes(kind))) throw new Error("Invalid member identity or agents");
  return { version: 1, role: "member", nodeId, agents: [...agents], gatewayKinds: [], destination: { ...destination } };
}

/** The host's approval dialog shows this name, which member setup takes from the short OS hostname. */
export { requireJoinName } from "./install-inputs.mts";

export function memberSetupOutcome(code: number, output: string): "admitted" | "pending" | "failed" {
  const lines = output.split(/\r?\n/u);
  if (code === 0 && (lines.includes("admitted: the sidecar acknowledged this member; feed and spawn readiness are separate checks") || lines.includes("member-install: Checked"))) return "admitted";
  const expiry = "member-install: Approval timed out. Rerun setup and approve the new request.";
  return code === 3 && lines.some(line => line === "member-install: Approve this machine in the web app, then rerun cairn setup."
    || line === expiry || line.startsWith(`${expiry} Log: `)) ? "pending" : "failed";
}

export async function retryMemberSetup(
  result: { code: number | null; text: string }, deadline: number,
  setup: (timeoutMs: number) => Promise<{ code: number | null; text: string }>,
  clock: { now: () => number; wait: (milliseconds: number) => Promise<void> } = { now: Date.now, wait },
) {
  while (memberSetupOutcome(result.code ?? 1, result.text) === "pending") {
    const remaining = deadline - clock.now();
    if (remaining <= 0) break;
    await clock.wait(Math.min(15_000, remaining));
    const timeoutMs = deadline - clock.now();
    if (timeoutMs <= 0) break;
    result = await setup(timeoutMs);
  }
  return result;
}

export function requireHostRevoke(output: string, nodeId: string): void {
  const lines = output.split(/\r?\n/u);
  if (!lines.includes(`Registry revoked: ${nodeId}`) || !lines.some(line => /^Registry generation: [1-9][0-9]*$/u.test(line))) {
    throw new Error("Member uninstall did not confirm host revocation");
  }
}

export function memberHandoffKey(): Buffer {
  const value = process.env.CAIRN_INSTALL_HANDOFF_KEY;
  delete process.env.CAIRN_INSTALL_HANDOFF_KEY;
  if (!value) throw new Error("Missing CAIRN_INSTALL_HANDOFF_KEY");
  if (!/^[a-fA-F0-9]{64}$/u.test(value)) throw new Error("CAIRN_INSTALL_HANDOFF_KEY must be a 32-byte hex key");
  return Buffer.from(value, "hex");
}

export function sealMemberAdmitLine(line: string, key: Buffer, run: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(run));
  const ciphertext = Buffer.concat([cipher.update(line, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function openMemberAdmitLine(sealed: Buffer, key: Buffer, run: string, machineName: string) {
  try {
    if (sealed.length <= 28 || sealed.length > 4096) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from(run));
    decipher.setAuthTag(sealed.subarray(12, 28));
    const line = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
    const match = /^cairn admit --review-research-host '([A-Za-z0-9._-]+)' -- '([A-Za-z0-9._-]+)' '((?:[^'\r\n]|'\\'')+)'\r?\n?$/u.exec(line);
    if (!match || !NODE_ID.test(match[1]!) || !NODE_ID.test(machineName) || match[2] !== machineName) throw new Error();
    return { reviewResearchHost: match[1]!, nodeId: machineName, secret: match[3]!.replaceAll("'\\''", "'") };
  } catch {
    throw new Error("Invalid member approval handoff");
  }
}

export function memberAdmissionConfirmed(code: number | null, output: string): boolean {
  return code === 0 && output.trim() === '{"status":"admitted"}';
}

const TERMINAL_ADMIT_BUDGET_MS = 240_000;
const TERMINAL_ADMIT_CEILING_MS = TERMINAL_ADMIT_BUDGET_MS + 65_000;

/** A person's `cairn`: the installed launcher, which carries Cairn's own Node; Windows runs the `.cmd` through cmd.exe. */
function installedCairnCommand(launcher: string, args: readonly string[], platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? { program: "cmd.exe", args: ["/d", "/c", launcher, ...args] } : { program: launcher, args: [...args] };
}

export async function approveMember(input: {
  launcher: string; handoff: string; run: string; machineName: string; evidence: string; summary: string; key?: Buffer;
}): Promise<{ nodeId: string; secretHash: string }> {
  await mkdir(dirname(input.evidence), { recursive: true, mode: 0o700 });
  const log = await open(input.evidence, "wx", 0o600);
  try {
    await log.write("Starting terminal member approval\n");
    const key = input.key ?? memberHandoffKey();
    const request = openMemberAdmitLine(await readFile(input.handoff), key, input.run, input.machineName);
    await new Promise<void>((resolve, reject) => {
      const admit = installedCairnCommand(input.launcher, ["admit", "--stdin"]);
      const child = spawn(admit.program, admit.args, {
        stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(TERMINAL_ADMIT_CEILING_MS), windowsHide: true,
      });
      let output = "";
      const record = (line: string) => {
        const safeLine = line.includes("cairn admit --review-research-host") ? "[admit line withheld]"
          : line.replaceAll(request.secret, "[credential withheld]");
        try { writeSync(log.fd, safeLine + "\n"); }
        catch { child.kill(); reject(new Error("Could not write member approval evidence")); }
      };
      createInterface({ input: child.stdout }).on("line", line => {
        if (output.length < 4096) output += line + "\n";
        record(line);
      });
      createInterface({ input: child.stderr }).on("line", record);
      child.stdin.on("error", () => {});
      child.once("error", () => reject(new Error("Terminal member approval could not run to completion")));
      child.once("close", code => {
        if (memberAdmissionConfirmed(code, output)) resolve();
        else reject(new Error(`Terminal member approval did not confirm admission (exit ${code})`));
      });
      child.stdin.end(JSON.stringify({ ...request, runBudgetMilliseconds: TERMINAL_ADMIT_BUDGET_MS }));
    });
    await appendFile(input.summary, `MEMBER approved machine=${input.machineName}\n`);
    return { nodeId: request.nodeId, secretHash: machineSecretHash(request.secret) };
  } catch (error) {
    await log.write(`${error instanceof Error ? error.message : "Terminal member approval failed"}\n`);
    throw error;
  } finally {
    await log.close();
  }
}
