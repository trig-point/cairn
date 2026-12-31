import { readFileSync } from "node:fs";
import { GOOGLE_LIMITS_ASK_AGAIN_MS, googleLimitsFileSchema, type GeminiAccountReading, type GeminiReadingWindow, type GoogleLimitsFile } from "@cairn/contract/fleet";
import { resetAccountIdReader } from "./reset-account-id.ts";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { parseGoogleQuota, type GoogleIdentity, type GoogleQuota, type GoogleQuotaWindows } from "@cairn/host-service/cliproxy-google-quota";
import type { CliproxyInstance } from "@cairn/host-service/cliproxy-install";
import { CLIPROXY_MANAGEMENT_TIMEOUT_MS, cliproxyReadFailure, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { writeFileDurably, type DurableWrite } from "../durable-write.ts";

type Stored = GoogleLimitsFile;
type Mark = NonNullable<Stored["refusal"]>;
type Windows = NonNullable<GeminiAccountReading["limits"]>;
type Reason = Extract<GeminiReadingWindow, { status: "unavailable" }>["reason"];
type Stop = "refused" | "stopped";
type QuestionAnswer = GoogleQuota | Readonly<{ kind: "lost" }>;
type KeepOutcome = Readonly<{ stopStep: boolean; refused: Mark | undefined }>;
type AskOutcome = Readonly<{ unusable: boolean; refused: Mark | undefined }>;

export type GoogleLimitsStep = Readonly<{ manage: CliproxyManagement; left: () => number; instance: CliproxyInstance | undefined }>;
export type GoogleLimitsOptions = Readonly<{
  path: string;
  windows?: GoogleQuotaWindows;
  write?: (path: string, contents: string, mode: number) => DurableWrite;
}>;

const STOPPED_LOG = "provider accounts: gemini limits stopped by an unfinished question; restart the balancer's container or delete google-limits.json";
const UTC_INSTANT = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?Z$/u;

const both = (reason: Reason): Windows => ({ fiveHour: { status: "unavailable", reason }, weekly: { status: "unavailable", reason } });
const askable = ({ state }: GeminiAccountReading): boolean => state === "active" || state === "paused";
const sameMark = (mark: Mark | null, instance: CliproxyInstance, account: string): boolean =>
  mark !== null && mark.containerId === instance.containerId && mark.startedAt === instance.startedAt && mark.account === account;

/** Fixed-width UTC key so nanosecond Docker start times compare without millisecond truncation. */
function utcKey(value: string): string | undefined {
  const match = UTC_INSTANT.exec(value);
  return match === null ? undefined : `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}Z`;
}

/** A mark ends only when this run is newer, or a different container started at the same instant. */
export function runEnded(mark: CliproxyInstance, instance: CliproxyInstance): boolean {
  const markTime = utcKey(mark.startedAt);
  const ourTime = utcKey(instance.startedAt);
  if (markTime === undefined || ourTime === undefined) return false;
  if (ourTime > markTime) return true;
  return ourTime === markTime && instance.containerId !== mark.containerId;
}

/**
 * Google's two windows per account, asked through the balancer and kept in one small file. A question is marked pending
 * in the file before it is sent, so nothing lives in memory and a failed post-question save keeps the stop on disk.
 */
export function createGoogleLimits({ path, windows, write = writeFileDurably, stepBudgetMs, onDiagnostic, now }: GoogleLimitsOptions & Readonly<{
  stepBudgetMs: number; onDiagnostic: (message: string) => void; now: () => number;
}>) {
  const resetAccountIdFor = resetAccountIdReader(`${path}.account-key`, onDiagnostic);
  function load(): Stored | undefined {
    try {
      return googleLimitsFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, accounts: {}, pending: null, refusal: null };
      onDiagnostic(`provider accounts: gemini limits file not read (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  }

  function save(stored: Stored): boolean {
    const written = write(path, `${JSON.stringify(stored)}\n`, 0o600).written;
    if (!written) onDiagnostic("provider accounts: gemini limits file not written");
    return written;
  }

  /** A refusal or an unfinished question still stands unless this run replaced it. */
  function standing(mark: Mark | null | undefined, instance: CliproxyInstance | undefined): Mark | undefined {
    if (mark === null || mark === undefined) return undefined;
    return instance !== undefined && runEnded(mark, instance) ? undefined : mark;
  }

  /** A standing pending mark older than one step budget can no longer belong to a running question. */
  function leftOver(stored: Stored | undefined, instance: CliproxyInstance | undefined): Mark | undefined {
    const mark = standing(stored?.pending, instance);
    if (mark === undefined) return undefined;
    const askedAt = stored?.accounts[mark.account]?.askedAt;
    return askedAt === undefined || now() - Date.parse(askedAt) >= stepBudgetMs ? mark : undefined;
  }

  /** Whether this account may be asked now; true only once the in-flight mark is written to the file. */
  function claim(account: string, instance: CliproxyInstance): boolean | "unusable" {
    const stored = load();
    if (stored === undefined) return "unusable";
    if (standing(stored.refusal, instance) !== undefined || standing(stored.pending, instance) !== undefined) return false;
    const last = stored.accounts[account];
    if (last !== undefined && now() - Date.parse(last.askedAt) < GOOGLE_LIMITS_ASK_AGAIN_MS) return false;
    const noted = { askedAt: new Date(now()).toISOString(), reading: last?.reading ?? null };
    return save({ version: 1, pending: { ...instance, account }, refusal: null, accounts: { ...stored.accounts, [account]: noted } })
      ? true : "unusable";
  }

  /** Completes or clears the pending mark; a thrown call or unsaved refusal stops this step's loop. */
  function keep(account: string, instance: CliproxyInstance, answer: QuestionAnswer): KeepOutcome {
    const stored = load();
    if (answer.kind === "failed" || answer.kind === "lost") {
      if (answer.kind === "failed") onDiagnostic("provider accounts: gemini limits not read");
      if (stored !== undefined && sameMark(stored.pending, instance, account)) save({ ...stored, pending: null });
      return { stopStep: answer.kind === "lost", refused: undefined };
    }
    const entry = stored?.accounts[account];
    const refused = answer.kind === "refused" ? { ...instance, account } : undefined;
    if (refused !== undefined) onDiagnostic("provider accounts: Google refused the gemini limits reading");
    const read = answer.kind === "read"
      ? { measuredAt: new Date(now()).toISOString(), fiveHour: answer.fiveHour, weekly: answer.weekly } : null;
    const pending = stored !== undefined && sameMark(stored.pending, instance, account) ? null : stored?.pending ?? null;
    const saved = stored !== undefined && entry !== undefined
      && save({ ...stored, pending, refusal: refused ?? stored.refusal, accounts: { ...stored.accounts, [account]: { ...entry, reading: read } } });
    return !saved && refused !== undefined ? { stopStep: true, refused } : { stopStep: false, refused: undefined };
  }

  async function question({ authIndex, project }: GoogleIdentity, instance: CliproxyInstance, step: GoogleLimitsStep): Promise<QuestionAnswer> {
    try {
      const reply = await step.manage({
        method: "POST", path: "/requests/api-call", target: "google-quota", authIndex, project, startedAt: instance.startedAt,
      });
      return reply.status === 200 ? parseGoogleQuota(reply.body, windows, onDiagnostic) : { kind: "failed" };
    } catch (error) {
      onDiagnostic(`provider accounts: gemini limits question failed (${cliproxyReadFailure(error)})`);
      return { kind: "lost" };
    }
  }

  /** One after another. Stops this step on an unusable file, a lost reply, a container mismatch, or an unsaved refusal. */
  async function ask(accounts: readonly (readonly [string, GoogleIdentity])[], step: GoogleLimitsStep): Promise<AskOutcome> {
    const { instance } = step;
    if (instance === undefined) return { unusable: false, refused: undefined };
    for (const [account, identity] of accounts) {
      if (step.left() < CLIPROXY_MANAGEMENT_TIMEOUT_MS) break;
      const claimed = claim(account, instance);
      if (claimed === "unusable") return { unusable: true, refused: undefined };
      if (!claimed) continue;
      const kept = keep(account, instance, await question(identity, instance, step));
      if (kept.stopStep) return { unusable: false, refused: kept.refused };
    }
    return { unusable: false, refused: undefined };
  }

  function kept(stored: Stored["accounts"][string]["reading"], after: Stop | null): Windows | undefined {
    if (stored === null) return undefined;
    const window = (value: typeof stored.fiveHour): GeminiReadingWindow => value === null
      ? { status: "unavailable", reason: "not-understood" }
      : { status: "read", ...value, measuredAt: stored.measuredAt, after };
    return { fiveHour: window(stored.fiveHour), weekly: window(stored.weekly) };
  }

  type View = Readonly<{ stored: Stored | undefined; refused: Mark | undefined; stop: Stop | undefined; asked: boolean; unusable: boolean }>;

  function windowsOf(row: GeminiAccountReading, account: string | undefined, { stored, refused, stop, asked, unusable }: View): Windows | undefined {
    const entry = account === undefined ? undefined : stored?.accounts[account];
    if (!askable(row)) return asked || entry !== undefined ? both("not-asked") : undefined;
    if (refused !== undefined && refused.account === account) return both("refused");
    if (stored === undefined || unusable) return both(stop ?? "failed");
    if (account === undefined) return asked ? both("failed") : undefined;
    const last = kept(entry?.reading ?? null, stop ?? null);
    if (last !== undefined) return last;
    if (stop !== undefined) return both(stop);
    return entry === undefined ? undefined : both("failed");
  }

  /** The rows with what is stored; `asked` also permits the questions that are due. */
  return async function withLimits(rows: readonly GeminiAccountReading[], identities: readonly (GoogleIdentity | null)[],
    asked: boolean, step: GoogleLimitsStep): Promise<GeminiAccountReading[]> {
    const accounts = rows.map((_row, index) => identities[index]).map((identity) => identity
      ? [machineSecretHash(identity.name), identity] as const : undefined);
    const due = accounts.filter((account, index) => account !== undefined && askable(rows[index]!)).map((account) => account!);
    const outcome = asked ? await ask(due, step) : { unusable: false, refused: undefined };
    const stored = load();
    const refused = standing(stored?.refusal, step.instance) ?? outcome.refused;
    const stopped = refused === undefined ? leftOver(stored, step.instance) : undefined;
    if (stopped !== undefined) onDiagnostic(STOPPED_LOG);
    const stop: Stop | undefined = refused !== undefined ? "refused" : stopped !== undefined ? "stopped" : undefined;
    const view = { stored, refused, stop, asked, unusable: outcome.unusable };
    return rows.map((row, index) => {
      const limits = windowsOf(row, accounts[index]?.[0], view);
      const identity = accounts[index]?.[1];
      const resetAccountId = identity === undefined ? undefined : resetAccountIdFor(identity.name);
      return { ...row, ...(resetAccountId === undefined ? {} : { resetAccountId }),
        ...(limits === undefined ? {} : { limits }) };
    });
  };
}
