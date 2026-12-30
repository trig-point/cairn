import { GATEWAY_UNREACHABLE_REASON, type GeminiWaitingReason } from "@cairn/contract";
import { MUSE_GATEWAY_REFUSALS as words, MUSE_UNCHECKED_REFUSALS } from "@cairn/contract/fleet";
import type { MuseSentence } from "./herdr-run.ts";

const verdicts: Readonly<Record<MuseSentence, GeminiWaitingReason | null>> = {
  [words["route-missing"]]: null,
  [words["choice-unknown"]]: null,
  [words["kinds-unreadable"]]: null,
  [words["route-mismatch"]]: null,
  [words["record-pending"]]: "mode change pending",
  [words["record-unreadable"]]: null,
  [words["gateway-unreachable"]]: GATEWAY_UNREACHABLE_REASON,
  [words["port-not-ready"]]: "gateway port not ready",
  [words["balancer-missing"]]: null,
  [words["model-not-served"]]: null,
  [words["key-rejected"]]: null,
  [words["start-refused"]]: null,
  [words["agy-settings-unwritten"]]: null,
  [words["agy-option-unsupported"]]: null,
  [words["agy-unregistered"]]: null,
  [words["agy-never-opened"]]: null,
  [words["gateway-key-missing"]]: null,
  [words["gateway-key-unsafe"]]: null,
  [words["herdr-native-restore-unverified"]]: null,
  [words["herdr-config-unverified"]]: "Herdr config unchecked",
  [words["gemini-marked-platform-unsupported"]]: null,
  [words["pane-shell-unsupported"]]: null,
  [words["agy-location-unsupported"]]: null,
  [words["unknown-route-key"]]: null,
  [words["resume-unavailable"]]: null,
  [words["acp-unavailable"]]: null,
  [words["route-changed"]]: null,
  [words["receipt-unavailable"]]: null,
  [words["marked-launch-unavailable"]]: null,
  [words["agy-unavailable"]]: null,
  [words["agy-script"]]: null,
  [words["conversation-on-gateway"]]: null,
  [words["conversation-on-own-sign-in"]]: null,
  [words["conversation-unrecorded"]]: null,
  [words["conversations-unreadable"]]: null,
  [MUSE_UNCHECKED_REFUSALS.resume]: "lock unreadable",
};

export function isMuseSentence(cause: string | undefined): cause is MuseSentence {
  return cause !== undefined && Object.hasOwn(verdicts, cause);
}

type Verdict = Readonly<{ retry: true; reason: GeminiWaitingReason }> |
  Readonly<{ retry: false; reason: MuseSentence | "another session" }>;

export function museRefusalVerdict(code: string, cause: string | undefined): Verdict | undefined {
  if (isMuseSentence(cause)) {
    const waiting = verdicts[cause];
    return waiting === null ? { retry: false, reason: cause } : { retry: true, reason: waiting };
  }
  if (cause === "mode change pending" && code === "busy") return { retry: true, reason: cause };
  if (code === "session-live") return { retry: false, reason: "another session" };
  if (code === "gateway-unreachable") return { retry: true, reason: GATEWAY_UNREACHABLE_REASON };
  return undefined;
}
