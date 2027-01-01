import { createHmac, randomBytes } from "node:crypto";
import { claudeSignInUrl, PAID_KEY_PREFIX, type ClaudeAccountsSignIn, type ProviderAccountsResult, type ProviderAccountsUnavailable, type ProviderAccountsWrite, type ProviderKeysResult, type ProviderKeysUnavailable } from "@cairn/contract";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { isPaidKeyAccount, isPlaceholderAccount, MAX_PROVIDER_USAGE_ACCOUNTS, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { transportDebugEnabled } from "@cairn/host-service";
import type { DockerRunner } from "../model-gateway/docker-exec.ts";
import { TEAMCLAUDE_ACCOUNTS_SCRIPT } from "../model-gateway/scripts/teamclaude-accounts.ts";
import type { ProviderAccountsPort } from "./codex-lb-accounts.ts";
import type { GatewayProviderKeysPort } from "./gateway-provider-keys.ts";
import type { GoogleAccountsPort } from "./google-accounts.ts";
import { placeholderAccountRow, teamClaudeAccountRow } from "./teamclaude-usage.ts";
import { record, sortByDisplayLabel, usageDisplayLabel } from "./usage-source.ts";

type ClaudeAccountsPort = Pick<ProviderAccountsPort, "list" | "write"> & Readonly<{
  signIn(request: ClaudeAccountsSignIn, signal: AbortSignal): Promise<ProviderAccountsResult>;
  /** Paid keys: added here, listed and removed with the accounts. */
  keys?: GatewayProviderKeysPort;
}>;
/** The accounts this gateway serves, by balancer. */
export type BalancerAccounts = Readonly<{ claude?: ClaudeAccountsPort; codex?: ProviderAccountsPort; gemini?: GoogleAccountsPort;
  grok?: NonNullable<import("../model-gateway/index.ts").ModelGateway["grokAccounts"]> }>;

const DOCKER_CAP_MILLISECONDS = 5_000;
const SCRIPT_CAP_MILLISECONDS = 15_000;
/** The whole of one sign-in step, inside the sidecar's 45 s, with the last read's share kept back from the code's send. */
const STEP_BUDGET_MILLISECONDS = 40_000;
const READ_RESERVE_MILLISECONDS = 15_000;
const FINISH_CAP_MILLISECONDS = 20_000;
/** Lets the script start and print after its own request ends. */
const EXIT_MARGIN_MILLISECONDS = 3_000;
const SCRIPT_INPUT = {
  configModule: "/app/src/config.js", configOpsModule: "/app/src/config-ops.js", configPath: "/data/teamclaude.json", statusUrl: "http://127.0.0.1:3456/teamclaude/status",
};

const unavailable = (reason: ProviderAccountsUnavailable): ProviderAccountsResult => ({ status: "unavailable", reason });

const noKey = (reason: ProviderKeysUnavailable): ProviderKeysResult => ({ status: "unavailable", reason });

/** A TeamClaude that is there but not running: no account can be read, and the key section says so. */
const stopped = unavailable("not-teamclaude");

/** What stopped a read of the accounts, in the key action's words. */
function keysFailure(result: ProviderAccountsResult): ProviderKeysResult {
  if (result === stopped) return noKey("container-stopped");
  const reason = result.status === "unavailable" ? result.reason : undefined;
  return noKey(reason === "not-teamclaude" ? "not-configured" : reason === "unsupported" ? "unsupported" : "read-failed");
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

type Entry = Readonly<{ id: unknown; handle: string; name: string; needsSignIn: boolean; signedIn: boolean; eligible: boolean; paid: boolean; stored: boolean; sole: boolean; identified: boolean; org: unknown; loadable: boolean }>;
type Inventory = Readonly<{ container: string; entries: readonly Entry[]; names: readonly unknown[]; ids: readonly unknown[]; running: readonly unknown[]; live: readonly (Record<string, unknown> | undefined)[]; identities: readonly unknown[]; rows: Extract<ProviderAccountsResult, { status: "available" }> }>;
type Attempt = Readonly<{ id: string; loginId: string; container: string; target: Readonly<{ id: unknown; name: string }> | undefined }>;

const unconfirmed: ProviderAccountsResult = { status: "unconfirmed" };

/** Why a change is not sent at all, judged on the read just before it. */
function refusal(request: ProviderAccountsWrite, target: Entry, before: Inventory): ProviderAccountsUnavailable | undefined {
  if (!target.sole) return "write-refused";
  // A paid key can always be removed, the last row too, and is never renamed.
  if (target.paid) return request.op === "remove" ? undefined : "write-refused";
  if (request.op === "rename") {
    if (request.label.toLowerCase().startsWith(PAID_KEY_PREFIX)) return "write-refused";
    // TeamClaude's reload matches a row without both identity ids by name, so a rename would drop the running account.
    if (!target.identified) return "write-refused";
    if (usageDisplayLabel(request.label, before.identities, []) === null) return "name-hidden";
    const wanted = request.label.toLowerCase();
    const taken = (name: unknown) => name === request.label || (name !== target.name && String(name).toLowerCase() === wanted);
    return before.names.some(taken) || before.running.some(taken) ? "write-refused" : undefined;
  }
  // TeamClaude exits on a file with no account row.
  if (before.ids.length <= 1) return "last-account";
  // TeamClaude removes by name, so the running server must know this row by it.
  if (before.running.includes(target.name)) return undefined;
  if (target.loadable) return "write-refused";
  // A row the server leaves out can't be checked that way; with no organisation, a name that reads as its email could be taken instead.
  const sameEmail = (name: unknown) => name !== target.name && String(name).replace(/ \(.*\)$/u, "") === target.name;
  return (typeof target.org !== "string" || target.org === "") && before.names.some(sameEmail) ? "write-refused" : undefined;
}

/** Whether a read after a change shows it: the file and the running server must agree, and every other row must remain. */
function shows(after: Inventory, before: Inventory, target: Entry, renamed: string | undefined): boolean {
  if (after.running.includes(target.name) || after.names.includes(target.name)) return false;
  if (!before.ids.every((id) => id === target.id || after.ids.includes(id))) return false;
  const entry = after.entries.find((other) => other.id === target.id);
  return renamed === undefined ? entry === undefined : entry?.name === renamed && after.running.includes(renamed);
}

/**
 * The Claude accounts of the TeamClaude this machine's gateway runs, read, signed in and changed inside its container. A handle
 * is an HMAC of the config entry's stored id under a key that lives as long as this process. One sign-in is held at a
 * time, and TeamClaude's own id for it stays here.
 */
export function createClaudeAccounts({ docker, onDiagnostic, now = Date.now, clock = () => performance.now() }: Readonly<{
  docker: DockerRunner; onDiagnostic: (message: string) => void; now?: () => number; clock?: () => number;
}>): ClaudeAccountsPort & Readonly<{ keys: GatewayProviderKeysPort }> {
  const handleKey = randomBytes(32);
  let attempt: Attempt | undefined;
  let working = false;

  /** A Docker call's own cap, or what is left before a step's deadline. */
  const within = (cap: number, deadline: number) => Math.floor(Math.min(cap, deadline - clock()));

  /** The running container's ID, or why its accounts cannot be read. Only the current pin takes the script. */
  async function container(signal: AbortSignal, deadline: number): Promise<string | ProviderAccountsResult> {
    const inspect = async (argumentsList: readonly string[]) =>
      await docker(argumentsList, undefined, Math.max(1, within(DOCKER_CAP_MILLISECONDS, deadline)), signal);
    const found = await inspect(["container", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.Image}}", MODEL_GATEWAY_CONTAINER_NAMES.claude]);
    const [id, running, image] = found.stdout.trim().split(" ");
    // 124 and 127: Docker was killed at its cap or could not be reached, which says nothing about TeamClaude.
    if (found.exitCode === 124 || found.exitCode === 127) return unavailable("read-failed");
    if (found.exitCode === 0 && running === "false") return stopped;
    if (found.exitCode !== 0 || running !== "true" || !/^[a-f0-9]{64}$/u.test(id ?? "")) return unavailable("not-teamclaude");
    const digests = await inspect(["image", "inspect", "--format", "{{json .RepoDigests}}", image!]);
    const list = parsed(digests.stdout);
    if (digests.exitCode !== 0 || !Array.isArray(list)) return unavailable("read-failed");
    if (list.includes(MODEL_GATEWAY_IMAGES.claude.repoDigest)) return id!;
    return unavailable(MODEL_GATEWAY_IMAGES.claude.earlier.some((pin) => list.includes(pin.repoDigest)) ? "unsupported" : "not-teamclaude");
  }

  async function script(container: string, input: object, cap: number, signal: AbortSignal) {
    const run = await docker(["exec", "-i", "--user", "1000:1000", container, "node", "--input-type=module", "-"],
      `const INPUT = ${JSON.stringify({ ...SCRIPT_INPUT, ...input })};\n${TEAMCLAUDE_ACCOUNTS_SCRIPT}`, cap, signal);
    return run.exitCode === 0 ? record(parsed(run.stdout)) : undefined;
  }

  async function read(signal: AbortSignal, deadline = Infinity): Promise<Inventory | ProviderAccountsResult> {
    const id = await container(signal, deadline);
    if (typeof id !== "string") return id;
    const cap = within(SCRIPT_CAP_MILLISECONDS, deadline);
    if (cap <= 0) return unavailable("read-failed");
    const reply = await script(id, {}, cap, signal);
    if (reply === undefined) return unavailable("read-failed");
    const refused = reply.refused;
    if (refused === "not-teamclaude" || refused === "authentication-failed") return unavailable(refused);
    const { accounts, rows, names, ids } = reply;
    if (refused !== undefined || !Array.isArray(accounts) || !Array.isArray(rows) || !Array.isArray(names) || !Array.isArray(ids)) return unavailable("read-failed");
    if (accounts.length > MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
    const observedAt = now();
    const stored = accounts.map((account) => record(account) ?? {});
    const entries: Entry[] = [];
    const listed = stored.flatMap((account, index) => {
      if (isPlaceholderAccount(account)) return [];
      // Status rows carry no id, so a row joins its entry only by a name no other entry or row holds.
      const named = rows.map(record).filter((row) => row?.name === account.name);
      const unique = account.name !== "" && names.filter((name) => name === account.name).length === 1;
      const alone = unique && named.length === 1;
      const identity = typeof account.id === "string" ? account.id : `${index}\0${String(account.name)}`;
      const handle = createHmac("sha256", handleKey).update(identity).digest("base64url");
      const state = { accountState: alone ? teamClaudeAccountRow(named[0]!, observedAt).accountState : "unknown" as const };
      // A change is sent by name, so the name and the stored id it is checked by must each belong to this entry alone.
      const sole = unique && account.name === String(account.name).trim() && typeof account.id === "string" && account.id !== ""
        && stored.filter((other) => other.id === account.id).length === 1;
      const paid = isPaidKeyAccount(account);
      entries.push({ id: account.id, handle, paid, stored: true, sole, identified: account.identified === true, org: account.org, loadable: account.loadable === true, name: String(account.name),
        needsSignIn: state.accountState === "sign-in-required",
        signedIn: state.accountState !== "sign-in-required" && state.accountState !== "unknown",
        eligible: sole && account.type === "oauth" && account.identified === true && account.delegated !== true });
      const displayLabel = usageDisplayLabel(account.name, Array.isArray(account.identities) ? account.identities : [], []);
      return [{ handle, displayLabel, ...state, ...(paid ? { paidKey: { switchedOn: account.disabled !== true } } : {}) }];
    });
    // A paid key the running server holds and the file does not is still billed, so it stays listed until a reload drops it.
    const live = rows.map((row) => record(row) ?? {});
    for (const row of live.filter((row) => isPaidKeyAccount(row) && !names.includes(row.name))) {
      const name = String(row.name);
      const handle = createHmac("sha256", handleKey).update(`live\0${name}`).digest("base64url");
      entries.push({ id: undefined, handle, name, paid: true, stored: false, sole: live.filter((other) => other.name === name).length === 1,
        needsSignIn: false, signedIn: false, eligible: false, identified: false, org: undefined, loadable: true });
      listed.push({ handle, displayLabel: usageDisplayLabel(name, [], []), accountState: teamClaudeAccountRow(row, observedAt).accountState, paidKey: { switchedOn: row.disabled !== true } });
    }
    sortByDisplayLabel(listed);
    const identities = stored.flatMap((account) => Array.isArray(account.identities) ? account.identities as unknown[] : []);
    return { container: id, entries, names, ids, running: live.map((row) => row.name), live, identities, rows: { status: "available", observedAt: new Date(observedAt).toISOString(), accounts: listed } };
  }

  async function start(request: Exclude<ClaudeAccountsSignIn, { op: "sign-in-code" }>, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const before = await read(signal);
    if (!("entries" in before)) return before;
    let target: Entry | undefined;
    if (request.op === "sign-in") {
      target = before.entries.find((entry) => entry.handle === request.handle);
      if (target === undefined) return unavailable("unknown-account");
      if (!target.needsSignIn) return unavailable("sign-in-not-needed");
      if (!target.eligible) return unavailable("write-refused");
    }
    attempt = undefined;
    const reply = await script(before.container, { op: "start", timeoutMs: DOCKER_CAP_MILLISECONDS, ...(target === undefined ? {} : { account: target.name }) },
      DOCKER_CAP_MILLISECONDS + EXIT_MARGIN_MILLISECONDS, signal);
    const url = claudeSignInUrl.safeParse(reply?.url);
    if (!url.success || typeof reply?.id !== "string") return unavailable("sign-in-failed");
    const id = randomBytes(16).toString("base64url");
    attempt = { id, loginId: reply.id, container: before.container, target: target && { id: target.id, name: target.name } };
    return { status: "link", attemptId: id, url: url.data, wrongAccount: false };
  }

  /**
   * What the read after a code shows this sign-in did, judged against the read just before it. An add TeamClaude calls a
   * refresh leaves the same ids and names its row; any other add leaves exactly one new one.
   */
  async function judged(current: Attempt, before: Inventory, reply: Record<string, unknown> | undefined,
    signal: AbortSignal, deadline: number): Promise<ProviderAccountsResult> {
    const after = await read(signal, deadline);
    if (!("entries" in after)) return unconfirmed;
    const ok = reply?.finished === "ok";
    if (current.target !== undefined) {
      const { id } = current.target;
      // With no success from TeamClaude, an account already signed in before the send was signed in by someone else.
      const ours = ok || before.entries.find((entry) => entry.id === id)?.needsSignIn === true;
      return ours && after.entries.find((entry) => entry.id === id)?.signedIn === true ? { status: "done" } : unconfirmed;
    }
    const had = before.entries.filter((entry) => entry.stored).map((entry) => entry.id);
    // A paid key is never what a sign-in added or refreshed.
    const added = after.entries.filter((entry) => !entry.paid && !had.includes(entry.id));
    if (!had.every((id) => after.entries.some((entry) => entry.id === id))) return unconfirmed;
    if (ok && reply.action === "updated") {
      const named = after.entries.filter((entry) => !entry.paid && entry.name !== "" && entry.name === reply.name);
      return added.length === 0 && named.length === 1 && named[0]!.signedIn ? { status: "done" } : unconfirmed;
    }
    return added.length === 1 && added[0]!.signedIn ? { status: "done", handle: added[0]!.handle } : unconfirmed;
  }

  async function finish(request: Extract<ClaudeAccountsSignIn, { op: "sign-in-code" }>, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const current = attempt;
    if (current?.id !== request.attemptId) return unconfirmed;
    if (transportDebugEnabled()) return unavailable("read-failed");
    const deadline = clock() + STEP_BUDGET_MILLISECONDS;
    // The container and the account are read again, so the code goes only where the link was made for.
    const before = await read(signal, deadline);
    if (!("entries" in before)) return before;
    // A replaced container never made this link.
    if (before.container !== current.container) {
      attempt = undefined;
      return unavailable("sign-in-expired");
    }
    const { target } = current;
    if (target !== undefined && !before.entries.some((entry) => entry.id === target.id && entry.name === target.name && entry.eligible)) {
      attempt = undefined;
      return unavailable("unknown-account");
    }
    const timeoutMs = Math.floor(Math.min(FINISH_CAP_MILLISECONDS, deadline - clock() - READ_RESERVE_MILLISECONDS - EXIT_MARGIN_MILLISECONDS));
    if (timeoutMs <= 0) return unavailable("read-failed");
    const reply = await script(before.container, { op: "finish", id: current.loginId, code: request.code, timeoutMs },
      timeoutMs + EXIT_MARGIN_MILLISECONDS, signal);
    const finished = reply?.finished;
    if (finished === "wrong-account") {
      const url = claudeSignInUrl.safeParse(reply?.url);
      if (url.success) return { status: "link", attemptId: current.id, url: url.data, wrongAccount: true };
    }
    // These leave the sign-in waiting for another paste.
    if (finished === "paste-refused" || finished === "busy") return unavailable(finished);
    attempt = undefined;
    if (finished === "sign-in-expired" || finished === "sign-in-failed") return unavailable(finished);
    return await judged(current, before, reply, signal, deadline);
  }

  /** Judged by a read after it, whatever TeamClaude answered, or whether it did. */
  async function change(request: ProviderAccountsWrite, signal: AbortSignal): Promise<ProviderAccountsResult> {
    const deadline = clock() + STEP_BUDGET_MILLISECONDS;
    const before = await read(signal, deadline);
    if (!("entries" in before)) return before;
    const target = before.entries.find((entry) => entry.handle === request.handle);
    if (target === undefined) return unavailable("unknown-account");
    const refused = refusal(request, target, before);
    if (refused !== undefined) return unavailable(refused);
    const renamed = request.op === "rename" ? request.label : undefined;
    const org = typeof target.org === "string" && target.org !== "" ? target.org : undefined;
    const timeoutMs = Math.floor(Math.min(DOCKER_CAP_MILLISECONDS, deadline - clock() - READ_RESERVE_MILLISECONDS - EXIT_MARGIN_MILLISECONDS));
    if (timeoutMs <= 0) return unavailable("read-failed");
    // An open sign-in for this account ends here, so its code can land on no other.
    if (attempt?.target?.id === target.id) attempt = undefined;
    const sent = target.paid ? { op: "remove-key", placeholder: placeholderAccountRow() } : { op: request.op };
    const reply = await script(before.container, { ...sent, account: target.name, accountId: target.id, org, name: renamed, timeoutMs },
      timeoutMs + EXIT_MARGIN_MILLISECONDS, signal);
    if (reply?.refused === "write-refused" || reply?.refused === "name-hidden") return unavailable(reply.refused);
    const after = await read(signal, deadline);
    if (!("entries" in after)) return unconfirmed;
    // A removed key is "done" only once the same server, having reloaded, no longer holds it.
    if (target.paid) {
      return reply?.reloaded === true && after.container === before.container && !after.running.includes(target.name) && !after.names.includes(target.name)
        ? { status: "done" } : unconfirmed;
    }
    return shows(after, before, target, renamed) ? { status: "done" } : unconfirmed;
  }

  /** "Added" only when the reload was acknowledged and a read of the same container shows one switched-off row by that name. */
  async function addKey(paidName: string, paidKey: string, signal: AbortSignal): Promise<ProviderKeysResult> {
    const deadline = clock() + STEP_BUDGET_MILLISECONDS;
    const before = await read(signal, deadline);
    if (!("entries" in before)) return keysFailure(before);
    if (usageDisplayLabel(paidName, before.identities, [paidKey]) === null) return noKey("name-hidden");
    const timeoutMs = Math.floor(Math.min(DOCKER_CAP_MILLISECONDS, deadline - clock() - READ_RESERVE_MILLISECONDS - EXIT_MARGIN_MILLISECONDS));
    if (timeoutMs <= 0) return noKey("read-failed");
    const reply = await script(before.container, { op: "add-key", paidName, paidKey, timeoutMs }, timeoutMs + EXIT_MARGIN_MILLISECONDS, signal);
    if (reply?.refused === "already-added" || reply?.refused === "name-taken") return noKey(reply.refused);
    const after = await read(signal, deadline);
    if (reply?.reloaded !== true || !("entries" in after) || after.container !== before.container || !after.ids.includes(reply.id)) return { status: "unconfirmed" };
    const live = after.live.filter((row) => row?.name === paidName);
    return live.length === 1 && live[0]!.type === "apikey" && live[0]!.disabled === true
      ? { status: "added", fingerprint: machineSecretHash(paidKey) } : { status: "unconfirmed" };
  }

  async function loggedKey(label: string, work: () => Promise<ProviderKeysResult>): Promise<ProviderKeysResult> {
    if (transportDebugEnabled()) return noKey("debug-on");
    let outcome = "failed";
    try {
      const result = await work();
      outcome = result.status === "unavailable" ? result.reason : result.status;
      return result;
    } finally {
      onDiagnostic(`provider keys: claude ${label} ended: ${outcome}`);
    }
  }

  const keys: GatewayProviderKeysPort = {
    // No fingerprints: the accounts list shows the rows. This says only that a key may be sent.
    list: (signal) => loggedKey("list", async () => {
      const id = await container(signal, Infinity);
      return typeof id === "string" ? { status: "available", fingerprints: [] } : keysFailure(id);
    }),
    add: (key, signal, name) => loggedKey("add", async () => {
      if (name === undefined) return noKey("write-refused");
      if (working) return noKey("busy");
      working = true;
      try {
        return await addKey(`${PAID_KEY_PREFIX}${name}`, key, signal);
      } finally {
        working = false;
      }
    }),
  };

  /** One change or sign-in step at a time, so a second click sends nothing. */
  async function alone(work: () => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> {
    if (working) return unavailable("busy");
    working = true;
    try {
      return await work();
    } finally {
      working = false;
    }
  }

  async function logged(label: string, work: () => Promise<ProviderAccountsResult>): Promise<ProviderAccountsResult> {
    let outcome = "failed";
    try {
      const result = await work();
      outcome = result.status === "available" ? "ok" : result.status === "unavailable" ? result.reason : result.status;
      return result;
    } finally {
      onDiagnostic(`provider accounts: claude ${label} ended: ${outcome}`);
    }
  }

  return {
    keys,
    list: (signal) => logged("list", async () => {
      const inventory = await read(signal);
      return "entries" in inventory ? inventory.rows : inventory;
    }),
    signIn: (request, signal) => logged(request.op === "sign-in" ? `sign-in ${request.handle}` : request.op,
      () => alone(() => request.op === "sign-in-code" ? finish(request, signal) : start(request, signal))),
    write: (request, signal) => logged(`${request.op} ${request.handle}`, () => alone(() => change(request, signal))),
  };
}
