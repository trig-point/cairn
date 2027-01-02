import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GOOGLE_COOLDOWNS_FILE, GOOGLE_LIMITS_ASK_AGAIN_MS, GOOGLE_LIMITS_OLD_MS, googleCooldownsFileSchema, googleLimitsFileSchema,
  type GeminiAccountReading, type GeminiReadingWindow, type GoogleCooldownMark, type GoogleCooldownsFile, type GoogleLimitsFile } from "@cairn/contract/fleet";
import { resetAccountIdReader } from "./reset-account-id.ts";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import type { ActiveCooldown } from "@cairn/host-service/cliproxy-google";
import type { GeminiAccountCooldowns } from "@cairn/host-service/cliproxy-gemini-usage";
import { parseGoogleQuota, type GoogleIdentity, type GoogleQuota, type GoogleQuotaWindows } from "@cairn/host-service/cliproxy-google-quota";
import type { CliproxyInstance } from "@cairn/host-service/cliproxy-install";
import { CLIPROXY_COOLDOWN_RESET_PATH, CLIPROXY_MANAGEMENT_TIMEOUT_MS, cliproxyHttpReadFailure, cliproxyReadFailure, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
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
const COOLDOWN_MATCH_TOLERANCE_MS = 60_000;

const lockSlot = (item: ActiveCooldown): string => machineSecretHash(`${item.scope}|${item.modelKey ?? ""}|${item.reason ?? ""}`);
// Blocked slots stay matched until the cleared lock ends, whatever retry_at a returning 429 carries.
const sameLock = (mark: GoogleCooldownMark, item: ActiveCooldown, slot: string): boolean =>
  mark.slot === slot && (mark.status !== "seen" || (item.retryAt !== null
    ? mark.retryAt === item.retryAt
    : mark.retryAt === null && Math.abs(mark.untilMs - item.untilMs) <= COOLDOWN_MATCH_TOLERANCE_MS));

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
  const cooldownsPath = join(dirname(path), GOOGLE_COOLDOWNS_FILE);
  const loadCooldowns = (): GoogleCooldownsFile | undefined => {
    try { return googleCooldownsFileSchema.parse(JSON.parse(readFileSync(cooldownsPath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, accounts: {} };
      onDiagnostic(`provider accounts: gemini cooldowns file not read (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  };
  const saveCooldowns = (stored: GoogleCooldownsFile): boolean => {
    const written = write(cooldownsPath, `${JSON.stringify(stored)}\n`, 0o600).written;
    if (!written) onDiagnostic("provider accounts: gemini cooldowns file not written");
    return written;
  };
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
  async function withLimits(rows: readonly GeminiAccountReading[], identities: readonly (GoogleIdentity | null)[],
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
  }

  function reconcileMarks(before: readonly GoogleCooldownMark[], active: readonly ActiveCooldown[], nowMs: number, seenAt: string) {
    const live = before.filter(mark => mark.untilMs > nowMs);
    const used = new Set<number>();
    let dirty = live.length !== before.length;
    const activeMarks = active.map(item => {
      const slot = lockSlot(item);
      const matchIndex = live.findIndex((mark, markIndex) => !used.has(markIndex) && sameLock(mark, item, slot));
      if (matchIndex >= 0) { used.add(matchIndex); return live[matchIndex]!; }
      dirty = true;
      return { slot, retryAt: item.retryAt, untilMs: item.untilMs, firstSeenAt: seenAt, clearedAt: null, status: "seen" as const };
    });
    const inactive = live.filter((_, markIndex) => !used.has(markIndex));
    const keptInactive = inactive.filter(mark => mark.status !== "seen");
    return { activeMarks, retained: [...activeMarks, ...keptInactive],
      inactiveCleared: keptInactive.filter(mark => mark.status === "cleared"), dirty: dirty || keptInactive.length !== inactive.length };
  }

  function updateMarksStatus(accountKey: string, targets: readonly GoogleCooldownMark[],
    status: GoogleCooldownMark["status"], clearedAt: string, requireSeen: boolean): boolean {
    const fresh = loadCooldowns();
    const current = fresh?.accounts[accountKey];
    if (fresh === undefined || current === undefined) return false;
    const indices = targets.map(target => current.findIndex(mark => mark.slot === target.slot
      && mark.retryAt === target.retryAt && mark.firstSeenAt === target.firstSeenAt && (!requireSeen || mark.status === "seen")));
    if (indices.some(matchIndex => matchIndex < 0)) return false;
    const changed = new Set(indices);
    return saveCooldowns({ version: 1, accounts: { ...fresh.accounts, [accountKey]: current.map((mark, idx) => changed.has(idx) ? { ...mark, status, clearedAt } : mark) } });
  }

  function readingCanClear(row: GeminiAccountReading, activeMarks: readonly GoogleCooldownMark[], nowMs: number): boolean {
    const reading = row.limits;
    if (reading?.fiveHour.status !== "read" || reading.weekly.status !== "read") return false;
    for (const window of [reading.fiveHour, reading.weekly]) {
      if (window.percentUsed >= 100 || nowMs - Date.parse(window.measuredAt) >= GOOGLE_LIMITS_OLD_MS) return false;
      if (window.resetAt !== null && Date.parse(window.resetAt) <= nowMs) return false;
    }
    const measuredMs = Math.min(Date.parse(reading.fiveHour.measuredAt), Date.parse(reading.weekly.measuredAt));
    return activeMarks.every(mark => mark.status === "seen" && measuredMs > Date.parse(mark.firstSeenAt));
  }

  async function sendReset(accountKey: string, authIndex: string, marks: readonly GoogleCooldownMark[], nowIso: string,
    step: GoogleLimitsStep): Promise<boolean> {
    if (!updateMarksStatus(accountKey, marks, "pending", nowIso, true)) return false;
    const reply = await step.manage({ method: "POST", path: CLIPROXY_COOLDOWN_RESET_PATH, body: { auth_index: authIndex } })
      .catch((error: unknown) => ({ status: undefined, reason: cliproxyReadFailure(error) }));
    const ok = reply.status === 200;
    const reason = reply.status === undefined ? reply.reason : cliproxyHttpReadFailure(reply.status);
    updateMarksStatus(accountKey, marks, ok ? "cleared" : "failed", nowIso, false);
    onDiagnostic(ok ? `provider accounts: cleared ${marks.length} gemini quota lock(s)` : `provider accounts: gemini quota lock reset failed (${reason})`);
    return ok;
  }

  /** Tracks when each lock was first seen and resets all-quota accounts once a newer Google reading shows room. */
  async function clearCooldowns({ rows, identities, cooldowns, seenAt, step, reserveMs }: Readonly<{
    rows: readonly GeminiAccountReading[]; identities: readonly (GoogleIdentity | null)[];
    cooldowns: readonly GeminiAccountCooldowns[]; seenAt: string; step: GoogleLimitsStep; reserveMs: number;
  }>): Promise<Readonly<{ rows: GeminiAccountReading[]; clearedIndices: ReadonlySet<number> }>> {
    const clearedIndices = new Set<number>();
    const loaded = loadCooldowns();
    if (loaded === undefined) return { rows: [...rows], clearedIndices };
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const nextAccounts = new Map<string, GoogleCooldownMark[]>(Object.entries(loaded.accounts));
    const clearedInfo = new Map<number, Readonly<{ count: number; at: string }>>();
    const toReset: { index: number; accountKey: string; authIndex: string; marks: GoogleCooldownMark[] }[] = [];
    let dirty = false;
    for (const [index, row] of rows.entries()) {
      const [identity, info] = [identities[index], cooldowns[index]];
      if (identity === null || identity === undefined || info === undefined) continue;
      const accountKey = machineSecretHash(identity.name);
      const { activeMarks, retained, inactiveCleared, dirty: changed } = reconcileMarks(nextAccounts.get(accountKey) ?? [], info.cooldowns, nowMs, seenAt);
      dirty ||= changed;
      if (retained.length === 0) nextAccounts.delete(accountKey);
      else nextAccounts.set(accountKey, retained);
      if (inactiveCleared.length > 0) clearedInfo.set(index, { count: inactiveCleared.length, at: inactiveCleared.map(mark => mark.clearedAt!).sort().at(-1)! });
      if (info.cooldowns.length > 0 && !info.hasUnrecognized && info.uniqueAuthIndex
        && info.cooldowns.every(item => item.reason === "quota") && readingCanClear(row, activeMarks, nowMs)) {
        toReset.push({ index, accountKey, authIndex: identity.authIndex, marks: activeMarks });
      }
    }
    if (dirty && !saveCooldowns({ version: 1, accounts: Object.fromEntries(nextAccounts) })) return { rows: [...rows], clearedIndices };
    for (const { index, accountKey, authIndex, marks } of toReset) {
      if (step.left() < reserveMs + CLIPROXY_MANAGEMENT_TIMEOUT_MS) break;
      if (await sendReset(accountKey, authIndex, marks, nowIso, step)) {
        clearedIndices.add(index);
        clearedInfo.set(index, { count: marks.length, at: nowIso });
      }
    }
    return {
      clearedIndices,
      rows: rows.map((row, index) => {
        const info = clearedInfo.get(index);
        const unpaused = clearedIndices.has(index) && row.state === "paused" ? { state: "active" as const, pausedUntil: null } : {};
        return info === undefined && !clearedIndices.has(index) ? row : { ...row, ...unpaused, ...(info === undefined ? {} : { clearedLocks: info }) };
      }),
    };
  }

  return Object.assign(withLimits, { clearCooldowns });
}
