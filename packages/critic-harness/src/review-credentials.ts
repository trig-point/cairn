import { randomUUID } from "node:crypto";
import { openSync, closeSync, constants, fstatSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isReviewCredentialSeatId, MAX_REVIEW_CREDENTIAL_SEATS, REVIEW_CREDENTIAL_SEATS, REVIEW_CREDENTIAL_TTL_MS, type ReviewCredentials } from "@cairn/contract/fleet";
import { parseReviewSeatId } from "@cairn/contract";
import { REVIEW_SEAT_CREDENTIALS_PREFIX } from "@cairn/contract/host-state-list";
import { resolveReviewExecutable, reviewLauncherFingerprint } from "./review-launcher.ts";
import { trustedSeatPath } from "./seat-tools.ts";
import { installedAdmissionDirectory } from "./review-admission/admission-host.ts";
import { type ReviewPanelSeat } from "./review-admission/profile.ts";
import { reviewSeatPlatform } from "./seat-signed-in.ts";
import { privateCredentialDirectory } from "./seat-credential.ts";
import { reviewCodexStore, reviewMachinePolicy, type ReviewCodexStore, type ReviewPreflight } from "./seat-cli-profile.ts";

type ReviewCredential = ReviewCredentials[number];
const maxReceiptBytes = 4096;
const unknown: ReviewPreflight = { policy: "unknown", version: "unknown", login: "unknown" };
type Context = { home: string; codexHome?: string | undefined; path?: string | undefined;
  codex?: string | undefined; claude?: string | undefined; notBefore?: number | undefined };


type Observation = { reading: ReviewPreflight; launcher: string; digest: string; at: number; store?: ReviewCodexStore };
function receiptPath(directory: string, seat: string): string {
  return join(directory, `${REVIEW_SEAT_CREDENTIALS_PREFIX}${seat}.json`);
}

export function recordReviewCredentials(directory: string, seat: ReviewPanelSeat | string, observation: Observation): void {
  const id = typeof seat === "string" ? seat : seat.id;
  if (!isReviewCredentialSeatId(id) || (typeof seat !== "string" && seat.transport !== "cli")) return;
  let pending: string | undefined;
  try {
    privateCredentialDirectory(directory);
    const final = receiptPath(directory, id);
    const contents = JSON.stringify(observation);
    if (Buffer.byteLength(contents) > maxReceiptBytes) return;
    pending = `${final}.${randomUUID()}.tmp`;
    writeFileSync(pending, contents, { mode: 0o600, flag: "wx" });
    renameSync(pending, final);
    pending = undefined;
  } catch { /* An advisory receipt cannot change the review result. */ }
  finally {
    if (pending !== undefined) {
      try { unlinkSync(pending); } catch { /* The partial file may not exist. */ }
    }
  }
}

function readReceipt(path: string): Observation | undefined {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.geteuid?.() ?? -1)
      || (info.mode & 0o777n) !== 0o600n || info.size > BigInt(maxReceiptBytes)) return undefined;
    const buffer = Buffer.alloc(maxReceiptBytes + 1);
    const length = readSync(file, buffer);
    if (length !== Number(info.size)) return undefined;
    return JSON.parse(buffer.toString("utf8", 0, length)) as Observation;
  } finally { closeSync(file); }
}

function observationFor(
  directory: string, seat: ReviewCredential["seat"], nodePlatform: ReviewCredential["platform"], now: number, context: Context,
): ReviewCredential | undefined {
  try {
    const receipt = readReceipt(receiptPath(directory, seat));
    if (receipt === undefined || !Number.isSafeInteger(receipt.at) || receipt.at > now || receipt.at < (context.notBefore ?? 0)) return undefined;
    const binary = parseReviewSeatId(seat, "review")?.provider === "codex" ? "codex" : "claude";
    const expected = context[binary] ?? resolveReviewExecutable(directory, trustedSeatPath(directory, context.path), binary);
    if (expected === undefined || receipt.launcher !== expected) return undefined;
    const ageMs = now - receipt.at;
    if (reviewLauncherFingerprint(expected) !== receipt.digest) return undefined;
    const saved = receipt.store;
    const login = binary === "codex" && receipt.reading.login === "signed-in"
      && (!sameStore(saved, reviewCodexStore(context.home, context.codexHome))) ? "unknown" : receipt.reading.login;
    const { cliVersion, version } = receipt.reading;
    return { policy: reviewMachinePolicy(binary, context.home), version, login, seat, platform: nodePlatform, ageMs: Math.min(ageMs, REVIEW_CREDENTIAL_TTL_MS), ...(cliVersion === undefined ? {} : { cliVersion }) };
  } catch { return undefined; }
}

function sameStore(saved: ReviewCodexStore | undefined, current: ReviewCodexStore | undefined): boolean {
  return saved !== undefined && current !== undefined && saved.path === current.path && saved.stamp === current.stamp;
}

export function readReviewCredentials(directory = installedAdmissionDirectory(), platform = process.platform, now = Date.now(),
  context: Context = { home: homedir(), codexHome: process.env.CODEX_HOME, path: process.env.PATH }): ReviewCredentials {
  const capability = reviewSeatPlatform(platform);
  const observed = new Map<string, ReviewCredential>();
  if (capability === "supported" && (platform === "darwin" || platform === "linux")) {
    try {
      privateCredentialDirectory(directory);
      for (const file of readdirSync(directory)) {
        if (!file.startsWith(REVIEW_SEAT_CREDENTIALS_PREFIX) || !file.endsWith(".json")) continue;
        const id = file.slice(REVIEW_SEAT_CREDENTIALS_PREFIX.length, -".json".length);
        if (!isReviewCredentialSeatId(id) || parseReviewSeatId(id, "review")?.provider === "muse") continue;
        const reading = observationFor(directory, id, capability, now, context);
        if (reading !== undefined) observed.set(id, reading);
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // An unprovisioned member has no observations.
    }
  }
  const pinned = REVIEW_CREDENTIAL_SEATS.map(id => {
    const reading = observed.get(id);
    observed.delete(id);
    return reading ?? { ...unknown, seat: id, platform: capability, ageMs: 0 };
  });
  return [...pinned, ...[...observed.values()].sort((left, right) => left.ageMs - right.ageMs)
    .slice(0, MAX_REVIEW_CREDENTIAL_SEATS - pinned.length)];
}
