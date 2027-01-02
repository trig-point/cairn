import { createHmac, randomBytes } from "node:crypto";
import {
  GOOGLE_REDIRECT_URL, googleSignInUrl, type ClaudeAccountsSignIn, type ProviderAccountsResult, type ProviderAccountsUnavailable, type ProviderAccountsWrite,
} from "@cairn/contract";
import type { GoogleAccount } from "@cairn/host-service/cliproxy-google";
import type { CliproxyInstance } from "@cairn/host-service/cliproxy-install";
import type { CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { transportDebugEnabled } from "@cairn/host-service";
import type { createMuseLimits } from "./muse-limits.ts";
import type { GoogleLimitsOptions } from "./google-limits.ts";

type Open = (signal: AbortSignal, remaining: () => number) =>
  Promise<(CliproxyManagement & Readonly<{ instance?: CliproxyInstance }>) | undefined>;
export type GoogleAccountsPort = Readonly<{
  museUsage?: ReturnType<typeof createMuseLimits>;
  list(signal: AbortSignal): Promise<ProviderAccountsResult>;
  usage(signal: AbortSignal, limits?: boolean, resetAccountIds?: boolean): Promise<ProviderAccountsResult>;
  write(request: ProviderAccountsWrite, signal: AbortSignal): Promise<ProviderAccountsResult>;
  signIn(request: ClaudeAccountsSignIn, signal: AbortSignal): Promise<ProviderAccountsResult>;
}>;

/** The whole of one step, inside the sidecar's 45 s, with the last list read's share kept back from what is sent. */
const STEP_BUDGET_MILLISECONDS = 40_000;
const READ_RESERVE_MILLISECONDS = 10_000;
/** How long the balancer waits for a paste. */
const LINK_MILLISECONDS = 5 * 60_000;

type Attempt = Readonly<{ id: string; state: string; began: number; target: string | undefined; before: ReadonlyMap<string, string> }>;
type Step = Readonly<{ manage: CliproxyManagement; left: () => number; instance: CliproxyInstance | undefined }>;

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });
const unconfirmed: ProviderAccountsResult = { status: "unconfirmed" };

export function accountWriteGuard() {
  let working = false;
  return async (work: () => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> => {
    if (working) return unavailable("busy");
    working = true;
    try { return await work(); }
    finally { working = false; }
  };
}

/** Loaded on first use: a connector without this gateway never loads the balancer's code. */
const balancerCode = async () => ({
  ...await import("@cairn/host-service/cliproxy-gemini-usage"),
  ...await import("@cairn/host-service/cliproxy-google"),
  ...await import("@cairn/host-service/cliproxy-gemini-pool"),
  ...await import("@cairn/host-service/cliproxy-management"),
  ...await import("./google-limits.ts"),
});

/** The state and the answer in a pasted address, or undefined unless it is this attempt's own callback. */
function callback(pasted: string, state: string): Readonly<{ code: string } | { error: string }> | undefined {
  if (!URL.canParse(pasted)) return undefined;
  const url = new URL(pasted);
  if (url.origin + url.pathname !== GOOGLE_REDIRECT_URL || url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  const states = url.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== state) return undefined;
  const answers = [...url.searchParams].filter(([name]) => name === "code" || name === "error");
  const [name, value] = answers[0] ?? [];
  if (answers.length !== 1 || value === undefined || value === "") return undefined;
  return name === "code" ? { code: value } : { error: value };
}

/** The balancer's own words for how a sign-in ended. Anything else is a failure. */
function endedReason(error: unknown): ProviderAccountsUnavailable {
  if (error === "Authentication failed") return "sign-in-denied";
  if (error === "OAuth flow timed out") return "sign-in-expired";
  return error === "Authenticated account does not match target credential" ? "wrong-account" : "sign-in-failed";
}

function json(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

/**
 * The Google accounts of the Gemini balancer this machine's gateway installed. A handle is an HMAC of the balancer's file
 * name under a key that lives as long as this process. One sign-in is held at a time, and only fixed words are logged.
 */
export function createGoogleAccounts({ open, onDiagnostic, limits, museUsage, now = Date.now, clock = () => performance.now(),
  pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); }) }: Readonly<{
  open: Open; onDiagnostic: (message: string) => void; limits?: GoogleLimitsOptions; museUsage?: ReturnType<typeof createMuseLimits>; now?: () => number; clock?: () => number; pause?: (milliseconds: number) => Promise<void>;
}>): GoogleAccountsPort {
  const handleKey = randomBytes(32);
  let attempt: Attempt | undefined;
  /** An attempt whose paste left this machine: what became of it is not known from a second paste. */
  let sent: string | undefined;
  const alone = accountWriteGuard();

  let withLimits: Promise<ReturnType<Awaited<ReturnType<typeof balancerCode>>["createGoogleLimits"]>> | undefined;

  const handleOf = (name: string) => createHmac("sha256", handleKey).update(name).digest("base64url");

  /** The management API with every call, opening included, held to what is left of this step. */
  async function step(signal: AbortSignal): Promise<Step | undefined> {
    const deadline = clock() + STEP_BUDGET_MILLISECONDS;
    const left = () => Math.floor(deadline - clock());
    const bounded = (limit: number) => AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, limit))]);
    const manage = await open(bounded(left()), left);
    if (manage === undefined) return undefined;
    // What changes something leaves the last read its share. A question to Google changes nothing.
    const reads = (request: Parameters<CliproxyManagement>[0]) => request.method === "GET" || "target" in request;
    return { left, instance: manage.instance, manage: (request) => manage(request, bounded(reads(request) ? left() : left() - READ_RESERVE_MILLISECONDS)) };
  }

  async function accounts({ manage }: Step): Promise<readonly GoogleAccount[]> {
    return await (await balancerCode()).readGoogleAccounts(manage, undefined, now());
  }

  async function holdsKey({ manage }: Step): Promise<boolean> {
    return (await (await balancerCode()).createCliproxyGeminiPool(manage).list()).length > 0;
  }

  async function list(current: Step): Promise<ProviderAccountsResult> {
    const rows = (await accounts(current)).map(({ name, state, pause }) => ({
      handle: handleOf(name), accountState: state, displayLabel: "Google account",
      ...(pause === undefined ? {} : { pause }),
    }));
    return { status: "available", observedAt: new Date(now()).toISOString(), accounts: rows };
  }

  /** The counts are read first, so nothing that happens to a question can cost them. */
  async function usage(current: Step, ask: boolean, resetAccountIds: boolean): Promise<ProviderAccountsResult> {
    const code = await balancerCode();
    const { manage } = current;
    let reading = await code.readCliproxyGeminiUsage(
      manage, code.createCliproxyGeminiPool(manage).list, undefined, now(), onDiagnostic,
    );
    let clearedIndices: ReadonlySet<number> | undefined;
    if (limits !== undefined && reading.accounts.rows !== null) {
      withLimits ??= Promise.resolve(code.createGoogleLimits({ ...limits, stepBudgetMs: STEP_BUDGET_MILLISECONDS, onDiagnostic, now }));
      const limitReader = await withLimits;
      let rows = await limitReader(reading.accounts.rows, reading.identities, ask, current);
      if (reading.cooldowns !== undefined && reading.seenAt !== undefined) {
        const cleared = await limitReader.clearCooldowns({
          rows, identities: reading.identities, cooldowns: reading.cooldowns,
          seenAt: reading.seenAt, step: current, reserveMs: READ_RESERVE_MILLISECONDS,
        });
        rows = cleared.rows;
        if (cleared.clearedIndices.size > 0) clearedIndices = cleared.clearedIndices;
      }
      reading = { ...reading, accounts: { rows, failure: null } };
    }
    const pausedModels = reading.readPausedModels === undefined ? undefined : await reading.readPausedModels(current.left, clearedIndices);
    const lists = code.geminiLists(pausedModels === undefined ? reading : { ...reading, pausedModels });
    if (!resetAccountIds && lists.accounts.status === "read") {
      for (const account of lists.accounts.rows) delete account.resetAccountId;
    }
    for (const [half, list] of [["accounts", lists.accounts], ["keys", lists.keys]] as const) {
      if (list.status === "not-read") onDiagnostic(`provider accounts: gemini usage ${half} not read: ${list.reason}`);
    }
    return { status: "usage", ...lists };
  }

  /** A failed cancel leaves the old link to expire, so it does not block the new one. */
  async function cancel({ manage }: Step, state: string): Promise<void> {
    try {
      const reply = await manage({ method: "DELETE", path: `/oauth/session?${new URLSearchParams({ state }).toString()}` });
      if (reply.status !== 200) onDiagnostic(`provider accounts: gemini cancel refused (HTTP ${reply.status})`);
    } catch (error) {
      onDiagnostic(`provider accounts: gemini cancel failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  async function start(current: Step, handle: string | undefined): Promise<ProviderAccountsResult> {
    const held = await accounts(current);
    if (await holdsKey(current)) return unavailable("key-present");
    const target = handle === undefined ? undefined : held.find((account) => handleOf(account.name) === handle);
    if (handle !== undefined && target === undefined) return unavailable("unknown-account");
    if (attempt !== undefined) await cancel(current, attempt.state);
    attempt = undefined;
    // Taken before the call: the balancer's own wait begins no later than its reply.
    const began = clock();
    const query = new URLSearchParams({ provider: "antigravity", ...(target === undefined ? {} : { name: target.name }) });
    const reply = await current.manage({ method: "GET", path: `/oauth/auth-url?${query.toString()}` });
    const { url, state } = json(reply.body);
    const link = googleSignInUrl.safeParse(url);
    if (reply.status !== 200 || !link.success || typeof state !== "string" || new URL(link.data).searchParams.get("state") !== state) {
      return unavailable("sign-in-failed");
    }
    const id = randomBytes(16).toString("base64url");
    attempt = { id, state, began, target: target?.name, before: new Map(held.map((account) => [account.name, account.stamp])) };
    return { status: "link", attemptId: id, url: link.data, wrongAccount: false };
  }

  /** How the sign-in the balancer accepted came to end, asked while the step has time for the list read after it. */
  async function ended(current: Step, state: string): Promise<ProviderAccountsResult | "ok"> {
    while (current.left() > READ_RESERVE_MILLISECONDS) {
      const reply = await current.manage({ method: "GET", path: `/oauth/status?${new URLSearchParams({ state }).toString()}` });
      const { status, error } = json(reply.body);
      if (reply.status !== 200) return unconfirmed;
      if (status === "ok") return "ok";
      if (status === "error") return error === "unknown or expired state" ? unconfirmed : unavailable(endedReason(error));
      await pause(500);
    }
    return unconfirmed;
  }

  /** "Done" only when one account is new or changed since the link was made, it is active, and it is the one asked for. */
  async function judged(current: Step, held: Attempt): Promise<ProviderAccountsResult> {
    // Counted before any filter: two changes at once can't say which one this sign-in made.
    const changed = (await accounts(current)).filter((account) => held.before.get(account.name) !== account.stamp);
    const one = changed.length === 1 ? changed[0]! : undefined;
    return one?.state === "active" && (held.target === undefined || one.name === held.target) ? { status: "done", handle: handleOf(one.name) } : unconfirmed;
  }

  /** The paste has left this machine, so every unclear end from here is "Not confirmed". */
  async function send(current: Step, held: Attempt, answer: Readonly<{ code: string } | { error: string }>): Promise<ProviderAccountsResult> {
    try {
      const reply = await current.manage({ method: "POST", path: "/oauth/callback", body: { provider: "antigravity", state: held.state, ...answer } });
      // The balancer knows no such link, or stopped waiting for it: nothing was stored.
      if (reply.status === 404 || (reply.status === 409 && clock() - held.began >= LINK_MILLISECONDS)) return unavailable("sign-in-expired");
      if (reply.status !== 200) return unconfirmed;
      const end = await ended(current, held.state);
      return end === "ok" ? await judged(current, held) : end;
    } catch (error) {
      onDiagnostic(`provider accounts: gemini sign-in had no clear answer (${error instanceof Error ? error.name : "unknown"})`);
      return unconfirmed;
    }
  }

  async function paste(current: Step, request: Extract<ClaudeAccountsSignIn, { op: "sign-in-code" }>): Promise<ProviderAccountsResult> {
    // A restart before the paste forgot the link.
    if (attempt?.id !== request.attemptId) return sent === request.attemptId ? unconfirmed : unavailable("sign-in-expired");
    const held = attempt;
    const answer = callback(request.code, held.state);
    if (answer === undefined) return unavailable("paste-refused");
    if (await holdsKey(current)) return unavailable("key-present");
    attempt = undefined;
    sent = held.id;
    return await send(current, held, answer);
  }

  async function remove(current: Step, handle: string): Promise<ProviderAccountsResult> {
    const target = (await accounts(current)).find((account) => handleOf(account.name) === handle);
    if (target === undefined) return unavailable("unknown-account");
    // An open sign-in for this account ends here, so its code can land on no other.
    if (attempt?.target === target.name) {
      await cancel(current, attempt.state);
      attempt = undefined;
    }
    try {
      const reply = await current.manage({ method: "DELETE", path: `/credentials?${new URLSearchParams({ name: target.name }).toString()}` });
      if (reply.status === 400 || reply.status === 403) return unavailable("write-refused");
    } catch (error) {
      // The list says whether it went.
      onDiagnostic(`provider accounts: gemini removal had no clear answer (${error instanceof Error ? error.name : "unknown"})`);
    }
    try {
      return (await accounts(current)).some((account) => account.name === target.name) ? unconfirmed : { status: "done" };
    } catch (error) {
      onDiagnostic(`provider accounts: gemini removal could not read the list (${error instanceof Error ? error.name : "unknown"})`);
      return unconfirmed;
    }
  }

  /** One step: opened, run and logged by its outcome. Anything thrown before something was sent reads as a failed read. */
  async function run(label: string, signal: AbortSignal, work: (current: Step) => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> {
    let outcome = "failed";
    try {
      const current = await step(signal);
      const result = current === undefined ? unavailable("not-in-gateway") : await work(current);
      outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason : result.status;
      return result;
    } catch (error) {
      const { cliproxyReadFailure } = await balancerCode();
      onDiagnostic(`provider accounts: gemini ${label} failed (${cliproxyReadFailure(error)})`);
      outcome = "read-failed";
      if (label !== "usage") return unavailable("read-failed");
      // The balancer could not be opened; the reason is the page's line.
      const failed = { status: "not-read", reason: cliproxyReadFailure(error) } as const;
      return { status: "usage", accounts: failed, keys: failed };
    } finally {
      // The reads repeat every minute, so only their failures are logged.
      if ((label !== "list" || outcome !== "ok") && outcome !== "usage") onDiagnostic(`provider accounts: gemini ${label} ended: ${outcome}`);
    }
  }

  return {
    ...(museUsage === undefined ? {} : { museUsage }),
    list: (signal) => run("list", signal, list),
    usage: (signal, ask = false, resetAccountIds = false) => run("usage", signal, (current) => usage(current, ask, resetAccountIds)),
    write: (request, signal) => alone(() => run(request.op, signal,
      (current) => request.op === "remove" ? remove(current, request.handle) : Promise.resolve(unavailable("write-refused")))),
    signIn: (request, signal) => alone(async () => {
      // With debug output on, Node prints what is sent, and the paste holds the code.
      if (transportDebugEnabled()) return unavailable("unsafe-link");
      // Answered before the balancer is opened, so a stopped one can't turn a sent paste into a failed read.
      if (request.op === "sign-in-code" && sent === request.attemptId) return unconfirmed;
      return await run(request.op, signal, (current) => request.op === "sign-in-code" ? paste(current, request)
        : start(current, request.op === "sign-in" ? request.handle : undefined));
    }),
  };
}

/** A sign-in starts and takes its paste only over a link that keeps a code private. */
export function refusingSignIn(port: GoogleAccountsPort): GoogleAccountsPort {
  return { ...port, signIn: () => Promise.resolve(unavailable("unsafe-link")) };
}
