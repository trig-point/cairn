import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { bindInstallProgress, installWait } from "../install-progress.ts";
import { admissionClock } from "../admission-probe.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tryTakeRunLock, protectInstallLock } from "@cairn/host-service";
import type { SetupStep } from "../setup-runner.ts";
import { SetupStepFailed } from "../setup-types.ts";
import type { SetupAnswers } from "../setup-answer-schema.ts";
import type { CloudflareCheck } from "./cloudflare-account.ts";
import type { CloudflareReadiness } from "./cloudflare-steps.ts";
import { CloudflareError, cloudflareFailureDetails, record, type CloudflareClient } from "./cloudflare-client.ts";
import { accountId, tunnelId, tunnelSecret, tunnelFiles, validIntent, type TunnelIntent } from "./cloudflare-tunnel-files.ts";

export type CloudflareTunnelResult = Readonly<{ tunnelId: string; credentialsPath: string }>;
export type CloudflareTunnelOptions = Readonly<{ client: CloudflareClient; accountId: string; nodeId: string; directory: string; platform: NodeJS.Platform; beforeWrite?: () => Promise<unknown>; writeOperations?: ConfigWriteOperations }>;
type TunnelCheck = CloudflareCheck<CloudflareTunnelResult> | { state: "unknown" | "conflicting"; code: "tunnel-create-uncertain" | "tunnel-missing"; reason: string; detail: string };
type RemoteTunnel = { id: string; account_tag: string; name: string; config_src: "local" | "cloudflare"; deleted_at: string | null; status?: unknown; conns_inactive_at?: unknown };
const unknown = (error?: unknown, operation = "tunnel read"): CloudflareCheck<never> => ({ state: "unknown", reason: tunnelFailure(operation, error).message });
const conflict = (): CloudflareCheck<never> => ({ state: "conflicting", reason: "Tunnel or credentials conflict. Choose another host name." });
function tunnelFailure(operation: string, error: unknown): SetupStepFailed | ConfigPublicationError {
  if (error instanceof ConfigPublicationError || error instanceof SetupStepFailed) return error;
  return new SetupStepFailed(`${operation} failed${cloudflareFailureDetails(error)}`);
}
function throwIfPublicationFailure(error: unknown): void {
  if (error instanceof ConfigPublicationError) throw error;
}
async function tunnelOperation<Value>(operation: string, run: () => Promise<Value>): Promise<Value> {
  try { return await run(); }
  catch (error) { throw tunnelFailure(operation, error); }
}
function failedCreateReading(reading: TunnelCheck, failure: Error | undefined): TunnelCheck {
  return failure !== undefined && (reading.state === "absent" || "code" in reading && reading.code === "tunnel-create-uncertain")
    ? { ...reading, reason: `${failure.message.split("\n")[0]}${"detail" in reading ? `\n${reading.detail}` : ""}` } : reading;
}
function remoteTunnel(value: unknown): value is RemoteTunnel {
  return record(value) && tunnelId(value.id) && accountId(value.account_tag) && typeof value.name === "string"
    && ["local", "cloudflare"].includes(String(value.config_src)) && (value.deleted_at === null || typeof value.deleted_at === "string");
}
// A connections reply whose page count disagrees with its item list cannot prove that nothing is connected.
function wholeList(info: unknown, length: number): boolean {
  return info === undefined || record(info) && (info.total_count === undefined || info.total_count === length) && (info.total_pages === undefined || info.total_pages === 0 || info.total_pages === 1);
}
function announced(result: TunnelCheck, line: string | undefined, notice?: (line: string) => void): TunnelCheck {
  if (result.state === "done-and-ours" && line !== undefined) notice?.(line);
  return result;
}
function credentials(intent: TunnelIntent, id: string) {
  return { AccountTag: intent.accountId, TunnelID: id, TunnelSecret: intent.secret };
}

export function cloudflareTunnel(options: CloudflareTunnelOptions) {
  if (!accountId(options.accountId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.nodeId) || !isAbsolute(options.directory)) throw new SetupStepFailed("Invalid tunnel setup inputs.");
  const name = `cairn-${options.nodeId}`;
  const intentPath = join(options.directory, "intent.json");
  const credentialsPath = join(options.directory, "credentials.json");
  const lockPath = join(options.directory, "lock.db");
  const files = tunnelFiles(options.directory, options.platform, options.beforeWrite, options.writeOperations);
  const read = (path: string) => tunnelOperation(
    path === intentPath ? "tunnel intent read" : "tunnel credential read", () => files.read(path),
  );
  const write = (path: string, value: unknown, replace: boolean) => tunnelOperation(
    path === intentPath ? "tunnel intent write" : "tunnel credential write", () => files.write(path, value, replace),
  );
  const request: CloudflareClient["request"] = (path, requestOptions) => tunnelOperation(
    path.endsWith("/token") ? "tunnel credential read" : path.endsWith("/connections") ? "tunnel connection read" : "tunnel read",
    () => options.client.request(path, requestOptions),
  );
  const endpoint = `/accounts/${options.accountId}/cfd_tunnel`;
  let createFailure: Error | undefined;
  const connected = (): CloudflareCheck<never> => ({ state: "conflicting", reason: `Tunnel ${name} is connected from another machine. Choose another node ID.` });
  type Observation = { check: TunnelCheck; intent?: TunnelIntent; candidate?: RemoteTunnel; leftover?: { lastConnected?: string } };
  function stopped(missing: boolean): TunnelCheck {
    const summary = missing ? "The saved Cloudflare tunnel is missing." : "Tunnel creation could not be confirmed.";
    const detail = `Check the Cloudflare dashboard for tunnel ${name} in account ${options.accountId}. Resolve or delete any tunnel from this attempt, then remove the private directory ${options.directory} before running setup again.`;
    return { state: missing ? "conflicting" : "unknown", code: missing ? "tunnel-missing" : "tunnel-create-uncertain", reason: `${summary}\n${detail}`, detail };
  }
  async function remoteSecret(candidate: RemoteTunnel, signal?: AbortSignal): Promise<string | undefined> {
    return tunnelOperation("tunnel credential read", async () => {
      const { result } = await request(`${endpoint}/${candidate.id}/token`, { signal });
      if (typeof result !== "string" || result.length > 16_384) throw tunnelFailure("tunnel credential read", undefined);
      const bytes = Buffer.from(result, "base64");
      try {
        const token: unknown = JSON.parse(bytes.toString("utf8"));
        if (!record(token) || !accountId(token.a) || !tunnelId(token.t) || !tunnelSecret(token.s)) throw tunnelFailure("tunnel credential read", undefined);
        return token.a === options.accountId && token.t === candidate.id ? token.s : undefined;
      } finally { bytes.fill(0); }
    });
  }
  async function matchesSecret(candidate: RemoteTunnel, intent: TunnelIntent, signal?: AbortSignal): Promise<boolean> {
    // A name alone cannot prove which request created a tunnel after a lost response.
    const secret = await remoteSecret(candidate, signal);
    if (secret === undefined) return false;
    const actual = Buffer.from(secret, "base64");
    const expected = Buffer.from(intent.secret, "base64");
    try { return actual.length === expected.length && timingSafeEqual(actual, expected); }
    finally { actual.fill(0); expected.fill(0); }
  }
  async function idle(candidate: RemoteTunnel, signal?: AbortSignal): Promise<CloudflareCheck<{ lastConnected?: string }>> {
    const { result } = await request(`${endpoint}/${candidate.id}`, { signal });
    if (!remoteTunnel(result) || result.id !== candidate.id || typeof result.status !== "string") return unknown();
    if (result.name !== name || result.account_tag !== options.accountId || result.config_src !== "local" || result.deleted_at !== null) return conflict();
    if (["healthy", "degraded"].includes(result.status)) return connected();
    if (!["down", "inactive"].includes(result.status)) return unknown();
    const reading = await request(`${endpoint}/${candidate.id}/connections`, { signal });
    if (!Array.isArray(reading.result) || !wholeList(reading.result_info, reading.result.length)) return unknown(undefined, "tunnel connection read");
    if (reading.result.length > 0) return connected();
    const inactive = result.conns_inactive_at;
    return { state: "done-and-ours", value: typeof inactive === "string" && Number.isFinite(Date.parse(inactive)) ? { lastConnected: inactive } : {} };
  }
  // Uninstall removes the local intent but leaves the tunnel, so a tunnel nothing is connected to is this node's to reuse.
  async function unclaimed(listed: RemoteTunnel[], intent: TunnelIntent | undefined, complete: unknown, signal?: AbortSignal): Promise<Observation> {
    const candidate = listed[0];
    if (listed.length !== 1 || candidate === undefined || intent !== undefined || complete !== undefined) return { check: conflict() };
    const free = await idle(candidate, signal);
    if (free.state !== "done-and-ours") return { check: free };
    return { check: { state: "absent", reason: "Reuse the Cloudflare tunnel from an earlier setup." }, candidate, leftover: free.value };
  }
  // A connector can come up while the secret is read, so the reuse intent is written only after a second idle read.
  async function startingIntent(before: Observation, signal?: AbortSignal): Promise<{ intent: TunnelIntent; line?: string }> {
    if (before.leftover === undefined || before.candidate === undefined) {
      const secret = randomBytes(32);
      try { return { intent: { version: 1, accountId: options.accountId, name, secret: secret.toString("base64"), attempted: false } }; }
      finally { secret.fill(0); }
    }
    const secret = await remoteSecret(before.candidate, signal);
    const again = await idle(before.candidate, signal);
    if (secret === undefined || again.state !== "done-and-ours") throw new SetupStepFailed("Tunnel reuse check failed.");
    const { lastConnected } = again.value;
    const when = lastConnected === undefined ? "" : `, last connected ${new Date(lastConnected).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })}`;
    return { intent: { version: 1, accountId: options.accountId, name, secret, attempted: true, tunnelId: before.candidate.id, reused: true },
      line: `Reusing tunnel ${name} (${before.candidate.id}${when}) from an earlier setup.` };
  }
  async function claimed(candidate: RemoteTunnel, intent: TunnelIntent, complete: unknown, signal?: AbortSignal): Promise<Observation> {
    if (candidate.config_src !== "local" || intent.tunnelId !== undefined && candidate.id !== intent.tunnelId) return { check: conflict() };
    const readback = await request(`${endpoint}/${candidate.id}`, { signal });
    if (!remoteTunnel(readback.result)) return { check: unknown() };
    if (readback.result.id !== candidate.id || readback.result.name !== name || readback.result.account_tag !== options.accountId || readback.result.config_src !== "local" || readback.result.deleted_at !== null) return { check: conflict() };
    if (!await matchesSecret(candidate, intent, signal)) return { check: conflict() };
    if (complete !== undefined && !isDeepStrictEqual(complete, credentials(intent, candidate.id))) return { check: conflict() };
    const free = intent.reused === true && complete === undefined ? await idle(candidate, signal) : undefined;
    if (free !== undefined && free.state !== "done-and-ours") return { check: free };
    return { intent, candidate, check: complete === undefined || intent.tunnelId === undefined ? { state: "absent", reason: "Publish tunnel credentials." } : { state: "done-and-ours", value: { tunnelId: candidate.id, credentialsPath } } };
  }
  async function observe(signal?: AbortSignal): Promise<Observation> {
    signal?.throwIfAborted();
    const saved = await read(intentPath);
    const complete = await read(credentialsPath);
    if (saved !== undefined && (!validIntent(saved) || saved.accountId !== options.accountId || saved.name !== name)) return { check: conflict() };
    const intent = saved;
    if (intent === undefined && complete !== undefined) return { check: conflict() };
    const listed = await tunnelOperation("tunnel list", () => options.client.list(`${endpoint}?name=${encodeURIComponent(name)}&is_deleted=false`, signal));
    if (!listed.every(remoteTunnel) || new Set(listed.map((item) => item.id)).size !== listed.length) return { check: unknown() };
    if (listed.some((item) => item.name !== name || item.account_tag !== options.accountId || item.deleted_at !== null)) return { check: conflict() };
    if (listed.length === 0) return { check: intent?.attempted || complete !== undefined ? stopped(complete !== undefined || intent?.tunnelId !== undefined) : { state: "absent", reason: "Create the Cloudflare tunnel." }, ...(intent ? { intent } : {}) };
    if (listed.length !== 1 || intent === undefined || !intent.attempted) return await unclaimed(listed, intent, complete, signal);
    return await claimed(listed[0]!, intent, complete, signal);
  }
  async function check(signal?: AbortSignal): Promise<TunnelCheck> {
    try { return failedCreateReading((await observe(signal)).check, createFailure); }
    catch (error) { return unknown(error, "tunnel check"); }
  }
  async function create(signal?: AbortSignal, notice?: (line: string) => void): Promise<TunnelCheck> {
    let release: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      await tunnelOperation("tunnel directory prepare", () => files.prepare());
      const lock = await tunnelOperation("tunnel lock", () => tryTakeRunLock(lockPath));
      if (lock.kind !== "held") return unknown(undefined, "tunnel lock");
      release = () => lock.lock.release();
      await tunnelOperation("tunnel lock protection", () => protectInstallLock(lockPath));
      const before = await observe(signal);
      if (before.check.state !== "absent") return before.check;
      let intent = before.intent;
      let line: string | undefined;
      createFailure = undefined;
      if (intent === undefined) {
        ({ intent, line } = await startingIntent(before, signal));
        await write(intentPath, intent, false);
      }
      if (before.candidate !== undefined) {
        intent = { ...intent, tunnelId: before.candidate.id };
        await write(intentPath, intent, true);
      } else {
        if (intent.attempted) return stopped(false);
        signal?.throwIfAborted();
        const pending = intent;
        try {
          const response = await options.client.request(endpoint, { method: "POST", body: { name, config_src: "local", tunnel_secret: pending.secret }, signal,
            beforeDispatch: async () => {
              const attempting = { ...pending, attempted: true };
              await write(intentPath, attempting, true);
              intent = attempting;
            } });
          const remote = response.result;
          if (remoteTunnel(remote) && remote.name === name && remote.account_tag === options.accountId && remote.config_src === "local" && remote.deleted_at === null) {
            intent = { ...intent, tunnelId: remote.id };
            await write(intentPath, intent, true);
          }
        } catch (error) {
          throwIfPublicationFailure(error);
          createFailure = tunnelFailure("tunnel create", error);
          if (intent.attempted && error instanceof CloudflareError && error.rejected) {
            intent = { ...intent, attempted: false };
            await write(intentPath, intent, true);
          }
        }
      }
      const after = await observe();
      if (after.check.state !== "absent" || after.candidate === undefined || after.intent === undefined) {
        return failedCreateReading(after.check, createFailure);
      }
      intent = { ...after.intent, tunnelId: after.candidate.id };
      await write(intentPath, intent, true);
      await write(credentialsPath, credentials(intent, after.candidate.id), false);
      return announced(await check(), line, notice);
    } catch (error) { throwIfPublicationFailure(error); return unknown(error, "tunnel create"); }
    finally { release?.(); }
  }
  const step: SetupStep<SetupAnswers> = { id: "cloudflare-tunnel", applies: (context) => context.answers.role === "host", check: (_context, signal) => check(signal), action: async (_context, handoffs, signal) => {
    const result = await create(signal, (line) => handoffs.notice?.(`cloudflare-tunnel: ${line}`));
    if (result.state !== "done-and-ours") throw new SetupStepFailed(result.reason);
  } };
  async function result(signal?: AbortSignal): Promise<CloudflareTunnelResult> {
    const reading = await check(signal);
    if (reading.state !== "done-and-ours") throw new SetupStepFailed(`Verify the Cloudflare tunnel first. ${reading.reason}`);
    return reading.value;
  }
  return { check, create, step, result };
}

export function setupCloudflareTunnel(getReadiness: (zoneName: string, signal?: AbortSignal) => Promise<CloudflareReadiness>, options: Omit<CloudflareTunnelOptions, "client" | "accountId"> & { zoneName: string }) {
  const session = async (signal?: AbortSignal) => {
    try { return cloudflareTunnel({ ...await getReadiness(options.zoneName, signal), ...options }); }
    catch (error) { throw tunnelFailure("tunnel readiness", error); }
  };
  const progress = bindInstallProgress();
  let actionFailure: Error | undefined;
  const step: SetupStep<SetupAnswers> = {
    id: "cloudflare-tunnel", applies: (context) => context.answers.role === "host",
    async check(_context, signal) {
      try {
        const tunnel = await session(signal);
        return failedCreateReading(await installWait({ progress, signal }, "checking Cloudflare tunnel", admissionClock, () => tunnel.check(signal)), actionFailure);
      }
      catch (error) { return unknown(error, "tunnel check"); }
    },
    async action(_context, handoffs, signal) {
      actionFailure = undefined;
      try {
        const tunnel = await session(signal);
        const result = await installWait({ progress, signal }, "creating Cloudflare tunnel", admissionClock, endLine => tunnel.create(signal, (line) => { endLine(); handoffs.notice?.(`cloudflare-tunnel: ${line}`); }));
        if (result.state !== "done-and-ours") throw new SetupStepFailed(result.reason);
      } catch (error) {
        throwIfPublicationFailure(error);
        actionFailure = tunnelFailure("tunnel create", error);
        throw actionFailure;
      }
    },
  };
  return { step, result: async (readiness: CloudflareReadiness, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return installWait({ progress, signal }, "reading Cloudflare tunnel", admissionClock, () => cloudflareTunnel({ ...readiness, ...options }).result(signal));
  } };
}
