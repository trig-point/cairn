import { randomUUID } from "node:crypto";
import { openSync, closeSync, constants, fstatSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REVIEW_CREDENTIAL_TTL_MS, type ReviewCredentials } from "@cairn/contract/fleet";
import { REVIEW_SEAT_CREDENTIALS_PREFIX } from "@cairn/contract/host-state-list";
import { resolveReviewExecutable, reviewLauncherFingerprint } from "./review-launcher.ts";
import { trustedSeatPath } from "./seat-tools.ts";
import { installedAdmissionDirectory } from "./review-admission/admission-host.ts";
import { fallbackReviewRoster, type ReviewPanelSeat } from "./review-admission/profile.ts";
import { reviewSeatPlatform } from "./seat-signed-in.ts";
import { privateCredentialDirectory } from "./seat-credential.ts";
import { reviewCodexStore, reviewMachinePolicy, type ReviewCodexStore, type ReviewPreflight } from "./seat-cli-profile.ts";

type ReviewCredential = ReviewCredentials[number];
const maxReceiptBytes = 4096;
const unknown: ReviewPreflight = { policy: "unknown", version: "unknown", login: "unknown" };
const cliSeats = fallbackReviewRoster.map(row => row.seat).filter(seat => seat.transport === "cli");
type Context = { home: string; codexHome?: string | undefined; path?: string | undefined;
  codex?: string | undefined; claude?: string | undefined; notBefore?: number | undefined };


type Observation = { reading: ReviewPreflight; launcher: string; digest: string; at: number; store?: ReviewCodexStore };
function receiptPath(directory: string, seat: string): string {
  return join(directory, `${REVIEW_SEAT_CREDENTIALS_PREFIX}${seat}.json`);
}

export function recordReviewCredentials(directory: string, seat: ReviewPanelSeat | string, observation: Observation): void {
  if (typeof seat === "string" ? !cliSeats.some(entry => entry.id === seat) : seat.transport !== "cli") return;
  const id = typeof seat === "string" ? seat : seat.id;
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
    const binary = seat === "codex-gpt-6.2-sol" ? "codex" : "claude";
    const expected = context[binary] ?? resolveReviewExecutable(directory, trustedSeatPath(directory, context.path), binary);
    if (expected === undefined || receipt.launcher !== expected) return undefined;
    const ageMs = now - receipt.at;
    if (reviewLauncherFingerprint(expected) !== receipt.digest) return undefined;
    const saved = receipt.store;
    const login = seat === "codex-gpt-6.2-sol" && receipt.reading.login === "signed-in"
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
  let readable = false;
  if (platform === "linux" || platform === "darwin") {
    try { privateCredentialDirectory(directory); readable = true; } catch { /* An unprovisioned member has no observations. */ }
  }
  return cliSeats.flatMap(seat => {
    if (seat.kind === "direct" || seat.kind === "gateway") return [];
    const id: ReviewCredential["seat"] | undefined = seat.id === "codex-gpt-6.2-sol" || seat.id === "sonnet"
      || seat.id === "conventions" || seat.id === "musewonder-1.0" ? seat.id : undefined;
    if (id === undefined) return [];
    const capability = reviewSeatPlatform(platform);
    const observed = seat.kind !== "muse" && capability === "supported" && readable ? observationFor(directory, id, capability, now, context) : undefined;
    return observed ?? { ...unknown, seat: id, platform: capability, ageMs: 0 };
  });
}
