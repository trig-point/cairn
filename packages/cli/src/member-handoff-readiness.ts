import { dirname } from "node:path";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { readGatewayCaFile, validatedGatewayCa } from "@cairn/sidecar/registry-install";
import { checkMemberPathAncestors, contained } from "./member-install-materials.ts";
import { readFileIdentity } from "./member-handoff-transaction.ts";
import WebSocket from "ws";
import { decodeSocketText, machineSubprotocols, memberQualificationUrl, parseMemberQualification,
  type MachineCredential, type MemberLaunchExpectation, type MemberQualification } from "@cairn/contract/fleet";
import { MEMBER_HANDOFF_CEILING_MILLISECONDS, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS, MEMBER_INSTALL_POLL_MILLISECONDS } from "@cairn/contract/install-config";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";

export async function probeMemberQualification(uplink: string, credential: MachineCredential, launch?: MemberLaunchExpectation,
  signal = AbortSignal.timeout(MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS)): Promise<MemberQualification> {
  signal.throwIfAborted();
  const url = memberQualificationUrl(uplink, launch);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, [...machineSubprotocols(credential.secret)], { followRedirects: false, maxPayload: 32_768 });
    const finish = (answer?: MemberQualification) => {
      signal.removeEventListener("abort", abort);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      if (answer === undefined) reject(Error("Host qualification unavailable."));
      else resolve(answer);
    };
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", () => finish());
    socket.once("close", () => finish());
    socket.once("message", (data) => {
      try { finish(parseMemberQualification(decodeSocketText(data))); }
      catch { finish(); }
    });
  });
}

const ATTEMPT_MILLISECONDS = 5_000;

export async function waitForHandoff(check: (signal: AbortSignal) => Promise<boolean>, label: string, failure: string, progress: ProgressContext = {},
  clock: AdmissionClock = admissionClock): Promise<void> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const cancel = clock.schedule(stop, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
  progress.signal?.addEventListener("abort", stop, { once: true });
  if (progress.signal?.aborted === true) stop();
  try {
    await installWait(progress, label, clock, async () => {
      try {
        while (!abort.signal.aborted) {
          // A stalled attempt yields to a retry instead of blocking the whole wait.
          const attempt = new AbortController();
          const cancelAttempt = clock.schedule(() => attempt.abort(), ATTEMPT_MILLISECONDS);
          const ready = await check(AbortSignal.any([abort.signal, attempt.signal])).finally(cancelAttempt);
          if (ready && !abort.signal.aborted) return;
          await clock.wait(MEMBER_INSTALL_POLL_MILLISECONDS, abort.signal);
        }
      } catch (error) { if (!abort.signal.aborted) throw error; }
      throw Error(failure);
    });
  } finally { cancel(); progress.signal?.removeEventListener("abort", stop); }
}

/** One budget for the forward handoff; rollback waits keep their own ceilings so they can still finish. */
export function handoffDeadline(clock: AdmissionClock = admissionClock): Readonly<{ signal: AbortSignal; cancel: () => void }> {
  const controller = new AbortController();
  return { signal: controller.signal, cancel: clock.schedule(() => controller.abort(), MEMBER_HANDOFF_CEILING_MILLISECONDS) };
}

export async function prepareHandoffCa(root: string, path: string, gateway: { gatewayNodeId: string; claudeCa?: string }): Promise<void> {
  const problems: string[] = [];
  if (!contained(root, path)) throw Error("Unsafe gateway certificate path.");
  await checkMemberPathAncestors(root, dirname(path), problems);
  if (problems.length > 0) throw Error("Unsafe gateway certificate path.");
  const ca = gateway.claudeCa === undefined ? undefined : validatedGatewayCa(gateway.claudeCa);
  if (ca?.kind !== "ok") throw Error("Cannot qualify the gateway certificate.");
  const existing = await readFileIdentity(path);
  if (existing === undefined) {
    await writeConfigFileAtomically(path, `# cairn-gateway-node: ${gateway.gatewayNodeId}\n${ca.bundle}`, { replaceExisting: false });
  }
  const current = await readFileIdentity(path);
  if (current === undefined || readGatewayCaFile(path, () => current.text.toString("utf8"))?.gatewayNodeId !== gateway.gatewayNodeId) {
    throw Error("Gateway certificate ownership changed.");
  }
}
