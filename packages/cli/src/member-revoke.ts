import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { connect } from "node:net";
import { parseExistingConfig, resolveSelfRevokeSocketPath, type ConfigEnvironment } from "@cairn/contract/config";
import { SELF_REVOKE_DEADLINE_MS, SELF_REVOKE_WAIT_MS, parseSidecarFrame, parseMachineCredential, selfRevokeProofText, type ConnectorRevokeSelfReplyFrame } from "@cairn/contract/fleet";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readInstallRecord } from "./host-install-record.ts";
import { readOptionalText } from "./host-install-config.ts";
import type { MemberInstallMetadata } from "./member-install-types.ts";
import { readProtectedText } from "./admission-files.ts";

type Member = Readonly<{ nodeId: string; socketPath: string; secret: string }>;
type Result = ConnectorRevokeSelfReplyFrame["result"] & Readonly<{ source?: "host" | "local" }>;
type InstalledMember = Member & Readonly<{ uplinkUrl: string; forkCommit: string; daemonProtocolVersion: number }>;
export async function installedMember(environment: ConfigEnvironment, metadata?: MemberInstallMetadata): Promise<InstalledMember | undefined> {
  const paths = resolveHostInstallPaths(environment, "");
  if (metadata === undefined) {
    const problems: string[] = [];
    const record = await readInstallRecord(paths.recordPath, problems);
    metadata = record.member;
  }
  if (metadata === undefined) return undefined;
  const text = await readOptionalText(paths.configPath);
  if (text === undefined) throw new Error("Member config missing");
  const config = parseExistingConfig(text, paths.configPath);
  if (config.daemon.nodeId !== metadata.nodeId || config.connector?.uplink.credentialPath !== metadata.credentialPath
    || config.connector.uplink.url !== metadata.uplinkUrl) throw new Error("Member identity changed");
  const credentialText = await readProtectedText(metadata.credentialPath);
  if (credentialText === undefined) throw new Error("Member credential missing");
  const credential = parseMachineCredential(JSON.parse(credentialText));
  if (credential.nodeId !== metadata.nodeId) throw new Error("Member identity changed");
  return { nodeId: metadata.nodeId, socketPath: resolveSelfRevokeSocketPath(config.connector.paths.stateRoot), secret: credential.secret,
    uplinkUrl: config.connector.uplink.url, forkCommit: config.connector.daemon.forkCommit, daemonProtocolVersion: config.connector.daemon.protocolVersion };
}

function verifiedResult(text: string, requestId: string, secret: string): Result {
  const raw = JSON.parse(text) as { source?: unknown; proof?: unknown; holderProof?: unknown };
  const reply = parseSidecarFrame(text);
  if (reply.type !== "connector.revoke.self.reply" || reply.requestId !== requestId
    || raw.source !== "host" && raw.source !== "local" || typeof raw.proof !== "string" || !/^[a-f0-9]{64}$/u.test(raw.proof)) throw new Error("Reply unconfirmed");
  const expected = createHmac("sha256", secret).update(selfRevokeProofText({ ...reply, source: raw.source })).digest();
  if (!timingSafeEqual(expected, Buffer.from(raw.proof, "hex"))) throw new Error("Reply unconfirmed");
  if (reply.result.kind !== "refused") return reply.result;
  const { holder, ...refusal } = reply.result;
  if (holder !== undefined && raw.source === "host" && typeof raw.holderProof === "string" && /^[a-f0-9]{64}$/u.test(raw.holderProof)) {
    const expectedHolder = createHmac("sha256", secret).update(selfRevokeProofText({ ...reply, source: raw.source }, holder)).digest();
    if (timingSafeEqual(expectedHolder, Buffer.from(raw.holderProof, "hex"))) return { ...refusal, source: raw.source, holder };
  }
  return { ...refusal, source: raw.source };
}

type RequestClock = Readonly<{ now(): number; schedule(callback: () => void, milliseconds: number): () => void }>;
const requestClock: RequestClock = { now: () => Date.now(), schedule: (callback, milliseconds) => {
  const handle = setTimeout(callback, milliseconds);
  return () => clearTimeout(handle);
} };

export function requestMemberRevoke(member: Member, clock: RequestClock = requestClock, signal?: AbortSignal): Promise<Result> {
  if (signal?.aborted === true) return Promise.resolve({ kind: "unconfirmed" });
  const requestId = randomUUID();
  const started = clock.now();
  const deadline = started + SELF_REVOKE_DEADLINE_MS;
  const waitDeadline = started + SELF_REVOKE_WAIT_MS;
  return new Promise((resolveResult) => {
    const socket = connect(member.socketPath);
    let bytes = Buffer.alloc(0);
    let settled = false;
    const finish = (result: Result) => {
      if (settled) return;
      settled = true;
      cancel();
      signal?.removeEventListener("abort", unconfirmed);
      socket.destroy();
      resolveResult(result);
    };
    const unconfirmed = () => finish({ kind: "unconfirmed" });
    const cancel = clock.schedule(unconfirmed, Math.max(0, waitDeadline - clock.now()));
    signal?.addEventListener("abort", unconfirmed, { once: true });
    // Ending a Windows named pipe can close its read side before the host replies.
    socket.once("connect", () => socket.write(`${JSON.stringify({ requestId, deadline })}\n`));
    socket.once("error", () => finish({ kind: "unconfirmed" }));
    socket.once("close", () => finish({ kind: "unconfirmed" }));
    socket.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 1024) { finish({ kind: "unconfirmed" }); return; }
      const newline = bytes.indexOf(10);
      if (newline < 0) return;
      try {
        const result = verifiedResult(bytes.subarray(0, newline).toString(), requestId, member.secret);
        finish(clock.now() < (result.kind === "committed" ? waitDeadline : deadline) ? result : { kind: "unconfirmed" });
      } catch { finish({ kind: "unconfirmed" }); }
    });
  });
}

export function printMemberRevoke(nodeId: string, result: Result, print: (line: string) => void): void {
  print(`Registry ${result.kind === "committed" ? "revoked" : result.kind}: ${nodeId}`);
  if (result.kind === "committed") print(`Registry generation: ${result.generation}`);
  if (result.kind === "refused") {
    const holder = result.holder;
    const since = holder === undefined ? undefined : new Intl.DateTimeFormat("en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
    }).format(new Date(holder.acquiredAt));
    const details = holder === undefined ? "" : ` (PID ${holder.pid}, ${holder.command}, since ${since})`;
    print(`${result.source === "local" ? "Local" : "Host"} refusal: ${result.reason}${details}`);
  }
  print(`On the host: cairn revoke ${nodeId}${result.kind === "committed" ? " --restart-sidecar" : ""}`);
}
