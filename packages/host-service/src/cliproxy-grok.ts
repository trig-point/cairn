import { createHash } from "node:crypto";
import { GROK_ACCOUNT_PREFIX, type ProviderAccountsResult, type ProviderAccountsUnavailable } from "@cairn/contract";
import { CliproxyEndpointRefusal, forcePrefixes, guarded, prefixesForcedAt, read, setAutoGuard } from "./cliproxy-endpoints.ts";
import { CLIPROXY_CREDENTIALS_PATH, CliproxyReadError, cliproxyReadFailure, type CliproxyManagement } from "./cliproxy-management.ts";

const PROVIDER = "xai";
const FIELDS = { prefix: GROK_ACCOUNT_PREFIX, request_retry: 0, disable_cooling: true };
const malformed = () => new CliproxyReadError("Invalid Grok account response.", "malformed-response");
const unavailable = (reason: ProviderAccountsUnavailable) => ({ status: "unavailable" as const, reason });
type GrokReason = Extract<ProviderAccountsResult, { status: "grok-unavailable" }>["reason"];
const grokUnavailable = (reason: GrokReason) => ({ status: "grok-unavailable" as const, reason });
const unconfirmed = { status: "unconfirmed" } as const;
const done = (handle: string) => ({ status: "done" as const, handle });

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  return value as Record<string, unknown>;
}

function parsed({ status, body }: Awaited<ReturnType<CliproxyManagement>>) {
  if (status !== 200) throw new CliproxyReadError("Grok account read refused.", "unexpected-http-status");
  try { return object(JSON.parse(body)); }
  catch (error) {
    if (error instanceof SyntaxError) throw malformed();
    throw error;
  }
}

type Account = Readonly<{ name: string; handle: string; active: boolean; claimed: boolean }>;
type Inventory = { kind: "account"; account: Account } | { kind: "unavailable"; reason: "no-login" | "duplicate-account" } | { kind: "missing-identity" };

export function createCliproxyGrok(manage: CliproxyManagement) {
  async function rows(signal?: AbortSignal) {
    const { files } = parsed(await manage({ method: "GET", path: CLIPROXY_CREDENTIALS_PATH }, signal));
    if (!Array.isArray(files)) throw malformed();
    return files.map(object).filter(file => file.provider === PROVIDER && file.account_type === "oauth");
  }

  async function inventory(signal?: AbortSignal): Promise<Inventory> {
    const files = await rows(signal);
    if (files.length !== 1) return { kind: "unavailable", reason: files.length === 0 ? "no-login" : "duplicate-account" };
    const [row] = files;
    const name = row!.name;
    if (typeof name !== "string" || !/^[^/\\]+\.json$/iu.test(name) || [...name].some(character => character < " ")) throw malformed();
    const path = `${CLIPROXY_CREDENTIALS_PATH}/download?${new URLSearchParams({ name })}` as const;
    const file = parsed(await manage({ method: "GET", path }, signal));
    if (file.type !== PROVIDER || file.auth_kind !== "oauth") throw malformed();
    const subject = typeof file.sub === "string" ? file.sub.trim() : "";
    if (subject === "") return { kind: "missing-identity" };
    const handle = createHash("sha256").update(`${PROVIDER}\0${subject}`).digest("base64url");
    const active = (row!.status === "active" || row!.status === "refreshing") && row!.disabled !== true && row!.unavailable !== true;
    const claimed = Object.entries(FIELDS).every(([key, value]) => file[key] === value);
    return { kind: "account", account: { name, handle, active, claimed } };
  }

  async function guards(signal?: AbortSignal) {
    const config = await read(manage, signal);
    if (config.prefixes?.has(GROK_ACCOUNT_PREFIX)) return "grok-prefix-taken";
    return guarded(config) && await prefixesForcedAt(manage, config.etag, signal) ? undefined : "grok-guards-unconfirmed";
  }

  function refused(error: unknown) {
    return unavailable(cliproxyReadFailure(error) === "container-stopped" ? "container-stopped" : "read-failed");
  }

  async function confirmClaim(account: Account, signal?: AbortSignal): Promise<ProviderAccountsResult> {
    const { name, handle } = account;
    const after = await inventory(signal);
    return after.kind === "account" && after.account.name === name && after.account.handle === handle
      && after.account.active && after.account.claimed && await guards(signal) === undefined ? done(handle) : unconfirmed;
  }

  return {
    async list(signal?: AbortSignal): Promise<ProviderAccountsResult> {
      try {
        const listing = await inventory(signal);
        if (listing.kind === "unavailable") return unavailable(listing.reason);
        if (listing.kind === "missing-identity") return grokUnavailable("grok-identity-missing");
        const { active, claimed, handle } = listing.account;
        const accountState = !active ? "grok-inactive" : !claimed ? "grok-not-claimed" : await guards(signal) ?? "active";
        return { status: "grok", accountState, handle };
      } catch (error) { return refused(error); }
    },

    async claim(signal?: AbortSignal): Promise<ProviderAccountsResult> {
      let sent = false;
      try {
        const listing = await inventory(signal);
        if (listing.kind === "unavailable") return unavailable(listing.reason);
        if (listing.kind === "missing-identity") return grokUnavailable("grok-identity-missing");
        if (!listing.account.active) return grokUnavailable("grok-inactive");
        const config = await read(manage, signal);
        if (config.prefixes?.has(GROK_ACCOUNT_PREFIX)) return grokUnavailable("grok-prefix-taken");
        await forcePrefixes(manage, config, signal);
        await setAutoGuard(manage, signal);
        const problem = await guards(signal);
        if (problem !== undefined) return grokUnavailable(problem);
        const before = await inventory(signal);
        if (before.kind === "unavailable") return unavailable(before.reason);
        if (before.kind === "missing-identity") return grokUnavailable("grok-identity-missing");
        const { name, handle, active, claimed } = before.account;
        if (name !== listing.account.name || handle !== listing.account.handle) return unavailable("wrong-account");
        if (!active) return grokUnavailable("grok-inactive");
        if (claimed) return done(handle);
        sent = true;
        const reply = await manage({ method: "PATCH", path: "/credentials/fields", body: { name, ...FIELDS } }, signal)
          .catch((error: unknown) => ({ status: undefined, failure: cliproxyReadFailure(error) }));
        if (reply.status === 400 || reply.status === 403) return unavailable("write-refused");
        return await confirmClaim(before.account, signal);
      } catch (error) {
        if (error instanceof CliproxyEndpointRefusal && !sent) {
          return error.problem === "writeRefused" ? unavailable("write-refused") : grokUnavailable("grok-guards-unconfirmed");
        }
        const failure = refused(error);
        return sent ? unconfirmed : failure;
      }
    },

    async remove(handle: string, signal?: AbortSignal): Promise<ProviderAccountsResult> {
      let sent = false;
      try {
        const before = await inventory(signal);
        if (before.kind === "unavailable") return unavailable(before.reason);
        if (before.kind === "missing-identity") return grokUnavailable("grok-identity-missing");
        if (before.account.handle !== handle) return unavailable("unknown-account");
        const path = `${CLIPROXY_CREDENTIALS_PATH}?${new URLSearchParams({ name: before.account.name })}` as const;
        sent = true;
        const reply = await manage({ method: "DELETE", path }, signal)
          .catch((error: unknown) => ({ status: undefined, failure: cliproxyReadFailure(error) }));
        if (reply.status === 400 || reply.status === 403) return unavailable("write-refused");
        return (await rows(signal)).length === 0 ? { status: "done" } : unconfirmed;
      } catch (error) {
        const failure = refused(error);
        return sent ? unconfirmed : failure;
      }
    },
  };
}
