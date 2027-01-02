import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultReviewModelSettings, type ReviewModelSettings } from "@cairn/contract";
import type { ReviewCredentials } from "@cairn/contract/fleet";
import { parentPort, workerData } from "node:worker_threads";
import { enabledReviewSeats, readReviewCredentials, resolveReviewRoster, privateCredentialDirectory, resolveQualifiedMuse, ReviewAdmission, verifyPrivateAccess,
  type ReviewAdmissionService, type ReviewCapacitySnapshot, type ReviewProfileInput } from "@cairn/critic-harness";

import { readSavedReviewModelSettings } from "../model-settings-reader.ts";

const maxPolicyBytes = 16_384;
const unknownCapacity = { activity: null, calibration: null };

function sameReviewCapacityRoster(document: ReviewModelSettings): boolean {
  const defaults = defaultReviewModelSettings();
  const workloads = (settings: ReviewModelSettings, list: "full" | "fast") =>
    JSON.stringify(enabledReviewSeats(resolveReviewRoster(settings[list], settings.conventions)));
  return workloads(document, "full") === workloads(defaults, "full") && workloads(document, "fast") === workloads(defaults, "fast");
}

let settingsReadReported = false;

async function capacityMatchesSettings(): Promise<boolean> {
  try {
    const answer = await readSavedReviewModelSettings(process.env);
    settingsReadReported = false;
    if (answer.status === "not-set") return true;
    return answer.status === "saved-copy" && (answer.copy.status === "not-set" || sameReviewCapacityRoster(answer.copy.document));
  } catch (error) {
    if (!settingsReadReported && !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      settingsReadReported = true;
      process.emitWarning(`Review capacity settings could not be read (${error instanceof Error ? error.name : "unknown error"})`);
    }
    return false;
  }
}

export async function authorizedReviewCapacity(service: ReviewAdmissionService): Promise<ReviewCapacitySnapshot> {
  const path = join(service.directory, "publication.json");
  try {
    privateCredentialDirectory(service.directory);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(service.uid) ||
        (before.mode & 0o777n) !== 0o600n || before.size > BigInt(maxPolicyBytes)) return unknownCapacity;
      verifyPrivateAccess(path);
      const buffer = Buffer.alloc(maxPolicyBytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== Number(before.size)) return unknownCapacity;
      const policy = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as {
        version?: number; nodeId?: string; uid?: number; directory?: string; profile?: ReviewProfileInput;
      };
      if (policy.version !== 1 || policy.nodeId !== service.nodeId || policy.uid !== service.uid ||
        policy.directory !== service.directory) return unknownCapacity;
      const profile = policy.profile;
      const muse = profile?.muse;
      const available = muse === undefined || typeof muse === "string" && resolveQualifiedMuse(service.directory, [dirname(muse)]) === muse;
      const { directory, uid, nodeId } = service;
      const snapshot = await ReviewAdmission.readCapacity({ directory, uid, nodeId, ...(available && profile !== undefined && { profile }) });
      const calibration = snapshot.calibration !== null && await capacityMatchesSettings() ? snapshot.calibration : null;
      const current = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const after = await current.stat({ bigint: true });
        return before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs ? { ...snapshot, calibration } : unknownCapacity;
      } finally { await current.close(); }
    } finally { await file.close(); }
  } catch { return unknownCapacity; }
}

export type ReviewCredentialSnapshot = { sampledAt: number; readings: ReviewCredentials };

const port = parentPort;
if (port !== null) {
  const { service, reviewContext } = workerData as { service: ReviewAdmissionService; reviewContext?: {
    home: string; path?: string; codexHome?: string; notBefore: number;
  } };
  port.on("message", () => {
    if (reviewContext === undefined) {
      void authorizedReviewCapacity(service).then(snapshot => port.postMessage(snapshot));
      return;
    }
    const sampledAt = Date.now();
    const readings = readReviewCredentials(service.directory, process.platform, sampledAt, {
      ...reviewContext, codex: service.profile?.codex, claude: service.profile?.claude,
    });
    port.postMessage({ sampledAt, readings } satisfies ReviewCredentialSnapshot);
  });
}
