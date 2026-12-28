import { readFileSync } from "node:fs";
import { GOOGLE_LIMITS_ASK_AGAIN_MS, googleLimitsFileSchema, type GeminiAccountReading, type GeminiReadingWindow, type GoogleLimitsFile } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { parseGoogleQuota, type GoogleIdentity, type GoogleQuota, type GoogleQuotaWindows } from "@cairn/host-service/cliproxy-google-quota";
import type { CliproxyInstance } from "@cairn/host-service/cliproxy-install";
import { cliproxyReadFailure, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { writeFileDurably } from "../durable-write.ts";

/** A question is started only with this much of the step left: the balancer's own call may take 15 s. */
const QUESTION_MILLISECONDS = 15_000;

type Stored = GoogleLimitsFile;
type Refusal = NonNullable<Stored["refusal"]>;
type Windows = NonNullable<GeminiAccountReading["limits"]>;
type Reason = Extract<GeminiReadingWindow, { status: "unavailable" }>["reason"];

export type GoogleLimitsStep = Readonly<{ manage: CliproxyManagement; left: () => number; instance: CliproxyInstance | undefined }>;
export type GoogleLimitsOptions = Readonly<{ path: string; windows?: GoogleQuotaWindows }>;

const both = (reason: Reason): Windows => ({ fiveHour: { status: "unavailable", reason }, weekly: { status: "unavailable", reason } });
const askable = ({ state }: GeminiAccountReading): boolean => state === "active" || state === "paused";

/**
 * Google's two windows per account, asked through the balancer and kept in one small file. A question is noted in the file
 * before it is sent, with no wait between reading and writing, so two reads at once can't both ask.
 */
export function createGoogleLimits({ path, windows, onDiagnostic, now }: GoogleLimitsOptions & Readonly<{
  onDiagnostic: (message: string) => void; now: () => number;
}>) {
  /** A refusal the file could not take. */
  let unsaved: Refusal | undefined;

  function load(): Stored | undefined {
    try {
      return googleLimitsFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, accounts: {}, refusal: null };
      onDiagnostic(`provider accounts: gemini limits file not read (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  }

  function save(stored: Stored): boolean {
    const written = writeFileDurably(path, `${JSON.stringify(stored)}\n`, 0o600).written;
    if (!written) onDiagnostic("provider accounts: gemini limits file not written");
    return written;
  }

  /** Google's refusal still stands for the run of the container that got it. */
  function standing(stored: Stored | undefined, instance: CliproxyInstance | undefined): Refusal | undefined {
    const held = unsaved ?? stored?.refusal ?? undefined;
    const ended = instance !== undefined && held !== undefined && (held.containerId !== instance.containerId || held.startedAt !== instance.startedAt);
    return ended ? undefined : held;
  }

  /** Whether this account may be asked now; true only once the question is noted. */
  function claim(account: string, instance: CliproxyInstance): boolean | "unusable" {
    const stored = load();
    if (stored === undefined) return "unusable";
    if (standing(stored, instance) !== undefined) return false;
    const last = stored.accounts[account];
    if (last !== undefined && now() - Date.parse(last.askedAt) < GOOGLE_LIMITS_ASK_AGAIN_MS) return false;
    const noted = { askedAt: new Date(now()).toISOString(), reading: last?.reading ?? null };
    return save({ version: 1, refusal: null, accounts: { ...stored.accounts, [account]: noted } }) ? true : "unusable";
  }

  function keep(account: string, instance: CliproxyInstance, answer: GoogleQuota): void {
    if (answer.kind === "failed") {
      onDiagnostic("provider accounts: gemini limits not read");
      return;
    }
    const stored = load();
    const entry = stored?.accounts[account];
    const refused = answer.kind === "refused" ? { ...instance, account } : undefined;
    if (refused !== undefined) onDiagnostic("provider accounts: Google refused the gemini limits reading");
    const read = answer.kind === "read"
      ? { measuredAt: new Date(now()).toISOString(), fiveHour: answer.fiveHour, weekly: answer.weekly } : null;
    const saved = stored !== undefined && entry !== undefined
      && save({ ...stored, refusal: refused ?? stored.refusal, accounts: { ...stored.accounts, [account]: { ...entry, reading: read } } });
    if (!saved && refused !== undefined) unsaved = refused;
  }

  async function question(account: string, { authIndex, project }: GoogleIdentity, step: GoogleLimitsStep): Promise<GoogleQuota> {
    try {
      const reply = await step.manage({ method: "POST", path: "/requests/api-call", target: "google-quota", authIndex, project });
      return reply.status === 200 ? parseGoogleQuota(reply.body, windows) : { kind: "failed" };
    } catch (error) {
      onDiagnostic(`provider accounts: gemini limits question failed (${cliproxyReadFailure(error)})`);
      return { kind: "failed" };
    }
  }

  /** One after another. Returns whether the file kept a question from being sent. */
  async function ask(accounts: readonly (readonly [string, GoogleIdentity])[], step: GoogleLimitsStep): Promise<boolean> {
    const { instance } = step;
    if (instance === undefined) return false;
    for (const [account, identity] of accounts) {
      if (step.left() < QUESTION_MILLISECONDS) break;
      const claimed = claim(account, instance);
      if (claimed === "unusable") return true;
      if (claimed) keep(account, instance, await question(account, identity, step));
    }
    return false;
  }

  function kept(stored: Stored["accounts"][string]["reading"], after: "refused" | null): Windows | undefined {
    if (stored === null) return undefined;
    const window = (value: typeof stored.fiveHour): GeminiReadingWindow => value === null
      ? { status: "unavailable", reason: "not-understood" }
      : { status: "read", ...value, measuredAt: stored.measuredAt, after };
    return { fiveHour: window(stored.fiveHour), weekly: window(stored.weekly) };
  }

  type View = Readonly<{ stored: Stored | undefined; refused: Refusal | undefined; asked: boolean; unusable: boolean }>;

  function windowsOf(row: GeminiAccountReading, account: string | undefined, { stored, refused, asked, unusable }: View): Windows | undefined {
    const entry = account === undefined ? undefined : stored?.accounts[account];
    if (!askable(row)) return asked || entry !== undefined ? both("not-asked") : undefined;
    if (refused !== undefined && refused.account === account) return both("refused");
    if (stored === undefined || unusable) return both(refused === undefined ? "failed" : "refused");
    if (account === undefined) return asked ? both("failed") : undefined;
    const last = kept(entry?.reading ?? null, refused === undefined ? null : "refused");
    if (last !== undefined) return last;
    if (refused !== undefined) return both("refused");
    return entry === undefined ? undefined : both("failed");
  }

  /** The rows with what is stored; `asked` also permits the questions that are due. */
  return async function withLimits(rows: readonly GeminiAccountReading[], identities: readonly (GoogleIdentity | null)[],
    asked: boolean, step: GoogleLimitsStep): Promise<GeminiAccountReading[]> {
    const accounts = rows.map((_row, index) => identities[index]).map((identity) => identity
      ? [machineSecretHash(identity.name), identity] as const : undefined);
    const due = accounts.filter((account, index) => account !== undefined && askable(rows[index]!)).map((account) => account!);
    const unusable = asked && await ask(due, step);
    const stored = load();
    const view = { stored, refused: standing(stored, step.instance), asked, unusable };
    return rows.map((row, index) => {
      const limits = windowsOf(row, accounts[index]?.[0], view);
      return limits === undefined ? row : { ...row, limits };
    });
  };
}
