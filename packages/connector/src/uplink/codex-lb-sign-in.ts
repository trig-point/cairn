import { randomBytes } from "node:crypto";
import {
  DEVICE_SIGN_IN_LONGEST_SECONDS, DEVICE_SIGN_IN_URL, deviceSignInCode, type ProviderAccountsResult, type ProviderAccountsSignIn, type ProviderAccountsUnavailable,
} from "@cairn/contract";
import { CODEX_LB_ROUTES, type CodexLbChange, type CodexLbInventory } from "./codex-lb-usage.ts";
import { record } from "./usage-source.ts";

/** codex-lb's own sentences for the ends Cairn names, from the pinned version. Any other reads as a failed sign-in. */
const FAILURES: readonly (readonly [string, ProviderAccountsUnavailable])[] = [
  ["Device code expired.", "sign-in-expired"],
  ["access_denied", "sign-in-denied"],
  ["The account you signed in as is not the one being re-authenticated.", "wrong-account"],
  ["Multiple accounts match the authenticated identity.", "duplicate-account"],
];

export type SignInRead = Readonly<{
  inventory: CodexLbInventory;
  witness: Readonly<{ send(change: CodexLbChange, signal: AbortSignal): Promise<Readonly<{ answered: boolean; refusal: string | undefined; body?: unknown }> | undefined> }>;
}>;

type Attempt = {
  readonly id: string; readonly flowId: string; readonly endsAt: number;
  /** The one account to sign in again; undefined for an add. */
  readonly accountId: string | undefined;
  readonly before: ReadonlySet<unknown>;
  /** How the start's log line named it. */
  readonly label: string;
  outcome?: ProviderAccountsResult;
};

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });
const unconfirmed: ProviderAccountsResult = { status: "unconfirmed" };

/**
 * One device sign-in at a time, held here: codex-lb answers "pending" for ever for a flow it no longer knows, so the
 * end time is kept on this side, and a newer start drops the older attempt before codex-lb is asked.
 */
export function createCodexLbSignIn({ read, handle, needsSignIn, now, onDiagnostic }: Readonly<{
  read(signal: AbortSignal): Promise<SignInRead | ProviderAccountsResult>;
  handle(accountId: string): string;
  needsSignIn(account: Record<string, unknown>): boolean;
  now(): number;
  onDiagnostic(message: string): void;
}>) {
  let attempt: Attempt | undefined;

  /** The one place an attempt gets its outcome, so its end is logged once. */
  function end(current: Attempt, result: ProviderAccountsResult): ProviderAccountsResult {
    if (current.outcome !== undefined) return current.outcome;
    onDiagnostic(`provider accounts: codex ${current.label} finished: ${result.status === "unavailable" ? result.reason : result.status}`);
    return current.outcome = result;
  }

  async function start(request: Exclude<ProviderAccountsSignIn, { op: "sign-in-status" }>, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const before = await read(signal);
    if (!("inventory" in before)) return before;
    const { accounts } = before.inventory;
    let accountId: string | undefined;
    if (request.op === "sign-in") {
      const target = accounts.find((account) => handle(account.accountId as string) === request.handle);
      if (target === undefined) return unavailable("unknown-account");
      if (!needsSignIn(target)) return unavailable("sign-in-not-needed");
      accountId = target.accountId as string;
    }
    attempt = undefined;
    const body = JSON.stringify({ forceMethod: "device", ...(accountId === undefined ? {} : { accountId }) });
    const sent = await before.witness.send({ method: "POST", path: CODEX_LB_ROUTES.signInStart, body }, signal);
    if (sent === undefined) return unavailable("read-failed");
    // With no reply at all a flow may be running.
    if (!sent.answered) return unconfirmed;
    // As for a change: a login without the right is refused by name.
    if (sent.refusal !== undefined && sent.refusal !== "account_not_found") return unavailable("write-refused");
    const flow = record(sent.body);
    const code = deviceSignInCode.safeParse(flow?.userCode);
    const seconds = flow?.expiresInSeconds;
    if (flow?.verificationUrl !== DEVICE_SIGN_IN_URL || !code.success || typeof flow.flowId !== "string"
      || typeof seconds !== "number" || !(seconds > 0)) return unavailable("sign-in-failed");
    const id = randomBytes(16).toString("base64url");
    attempt = { id, flowId: flow.flowId, accountId, label: request.op === "add" ? "add" : `sign-in ${request.handle}`, before: new Set(accounts.map((account) => account.accountId)),
      endsAt: now() + Math.min(seconds, DEVICE_SIGN_IN_LONGEST_SECONDS) * 1000 };
    return { status: "code", attemptId: id, url: DEVICE_SIGN_IN_URL, code: code.data };
  }

  /** An add names a row only when exactly one is new; a listed identity that was refreshed makes none. */
  function judged(current: Attempt, accounts: CodexLbInventory["accounts"]): ProviderAccountsResult {
    if (current.accountId !== undefined) {
      const target = accounts.find((account) => account.accountId === current.accountId);
      return target !== undefined && !needsSignIn(target) ? { status: "done" } : unconfirmed;
    }
    const added = accounts.filter((account) => !current.before.has(account.accountId));
    return added.length === 1 ? { status: "done", handle: handle(added[0]!.accountId as string) } : unconfirmed;
  }

  async function status(attemptId: string, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const current = attempt;
    if (current?.id !== attemptId) return unconfirmed;
    if (current.outcome !== undefined) return current.outcome;
    const listed = await read(signal);
    // Past the code's end an unread list settles nothing more.
    if (!("inventory" in listed)) return now() >= current.endsAt ? end(current, unconfirmed) : listed;
    const path = `${CODEX_LB_ROUTES.signInStatus}?flowId=${encodeURIComponent(current.flowId)}`;
    const sent = await listed.witness.send({ method: "GET", path }, signal);
    const flow = record(sent?.body);
    if (flow?.status === "error") {
      const message = typeof flow.errorMessage === "string" ? flow.errorMessage : "";
      return end(current, unavailable(FAILURES.find(([opening]) => message.startsWith(opening))?.[1] ?? "sign-in-failed"));
    }
    if (flow?.status === "success") {
      const after = await read(signal);
      // Unread accounts settle nothing yet; the next poll reads them again.
      return "inventory" in after ? end(current, judged(current, after.inventory.accounts)) : after;
    }
    if (now() >= current.endsAt) return end(current, unavailable("sign-in-expired"));
    return flow?.status === "pending" ? { status: "pending" } : unavailable("read-failed");
  }

  return { start, status };
}
