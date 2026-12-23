import { open } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { webhookSettingsSchema, type CairnConfig } from "@cairn/contract/config";
import { hostListenerPorts } from "@cairn/contract/install-config";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";
import { LINEAR_WEBHOOK_PATH, linearWebhookRoute, type TrackedProject, type WebhookSigner } from "./linear-webhook.ts";
import { startWebhookListener } from "./webhook-listener.ts";
import { WebhookStore } from "./webhook-store.ts";

type LinearSettings = NonNullable<ReturnType<typeof webhookSettingsSchema.parse>["linear"]>;
/** The webhooks Settings stores, on a platform with a vault. `loading` until the vault and its connections are read. */
type StoredWebhooks = Readonly<{
  signers: () => readonly WebhookSigner[];
  loading: () => boolean;
  /** Sees every reply of the Linear route, so a check of the public address can tell this listener from another server. */
  observe: (headers: IncomingHttpHeaders, status: number) => void;
}>;
/**
 * Off with no reason means nothing is configured, so there is nothing to report. On with no secret, the listener serves
 * the stored webhooks only, and `dropped` says what was wrong with the `linear` block, if there was one.
 */
export type WebhookGate =
  | Readonly<{ on: true; port: number; linear: LinearSettings; secret: string }>
  | Readonly<{ on: true; port: number; dropped?: string }>
  | Readonly<{ on: false; reason?: string }>;

/**
 * Decides once, before any listener opens, whether webhooks run. The block is read apart from the root config, its port
 * may not be any port the config declares, and the secret file must be private to this user. Where Settings can store
 * webhooks (`stored`), a problem with the `linear` block or its file drops only that secret.
 */
export async function webhookGate(config: CairnConfig, inspect = inspectNativeFile, platform = process.platform,
  connected: (connectionId: string) => boolean | undefined = (connectionId) => Object.hasOwn(config.sidecar.linear?.connections ?? {}, connectionId), stored = false): Promise<WebhookGate> {
  if (config.sidecar.webhooks === undefined) return { on: false };
  const reading = webhookSettingsSchema.safeParse(config.sidecar.webhooks);
  let settings: Readonly<{ port: number; linear?: LinearSettings | undefined }>;
  let dropped: string | undefined;
  if (reading.success) {
    settings = reading.data;
  } else {
    const paths = new Set(reading.error.issues.map((issue) => ["sidecar", "webhooks", ...issue.path.map(String)].join(".")));
    dropped = `invalid settings at ${[...paths].join(", ")}`;
    if (!stored || reading.error.issues.some((issue) => issue.path[0] !== "linear")) return { on: false, reason: dropped };
    // Every issue is inside `linear`, so the port passed its own check.
    settings = { port: (config.sidecar.webhooks as { port: number }).port };
  }
  const { port, linear } = settings;
  const ports = hostListenerPorts(config, {
    gatewayMachine: config.modelRelay?.gatewayNodeId === config.daemon.nodeId,
    notificationsPort: config.notifications?.kind === "configured" ? config.notifications.config.port : undefined,
  });
  if (ports.includes(port)) return { on: false, reason: `port ${port} is already configured for another listener` };
  if (linear !== undefined) {
    const secret = connected(linear.connectionId) === false ? { refused: `no Linear connection is named ${linear.connectionId}` }
      : await readPrivateSecret(linear.secretPath, inspect, platform);
    if (typeof secret === "string") return { on: true, port, linear, secret };
    dropped = secret.refused;
  }
  if (stored) return { on: true, port, ...(dropped === undefined ? {} : { dropped }) };
  return { on: false, ...(dropped === undefined ? {} : { reason: dropped }) };
}

/**
 * Opens the store and the listener, with one route per configured sender, only after the gate says on. Settings reads
 * the port and the `linear` block too, before it creates a webhook. A failure at any step is reported once and leaves webhooks off.
 */
export function startWebhooks(options: Readonly<{
  config: CairnConfig;
  statePath: string;
  tracked: () => readonly TrackedProject[] | undefined;
  diagnostics: (message: unknown) => void;
  inspect?: typeof inspectNativeFile;
  /** Whether a Linear connection has this name now, or undefined while that is not known yet; asked at startup and for every delivery. */
  connected?: (connectionId: string) => boolean | undefined;
  stored?: StoredWebhooks | undefined;
  /** Called with the store once webhooks run and after each accepted delivery, then with undefined before the store closes. */
  onPending?: (store: WebhookStore | undefined) => void;
}>): () => Promise<void> {
  let stopped = false;
  const running = (async () => {
    const gate = await webhookGate(options.config, options.inspect, undefined, options.connected, options.stored !== undefined);
    if (!gate.on) {
      if (gate.reason !== undefined) options.diagnostics(`Webhooks are off: ${gate.reason}.`);
      return undefined;
    }
    if (stopped) return undefined;
    const configured: readonly WebhookSigner[] = "secret" in gate ? [{ connectionId: gate.linear.connectionId, organizationId: gate.linear.organizationId, secret: gate.secret }] : [];
    if ("dropped" in gate) options.diagnostics(`The Linear webhook in the host config is off: ${gate.dropped}.`);
    const { stored } = options;
    const store = WebhookStore.open(`${options.statePath}.webhooks`);
    try {
      const linearRoute = linearWebhookRoute({ store, tracked: options.tracked,
        signers: () => stored === undefined ? configured : [...configured, ...stored.signers()], ...(stored === undefined ? {} : { loading: stored.loading }),
        ...(options.connected === undefined ? {} : { connected: options.connected }), onAccepted: () => { if (!stopped) options.onPending?.(store); } });
      const routes = new Map([[LINEAR_WEBHOOK_PATH, (...delivery: Parameters<typeof linearRoute>) => {
        const reply = linearRoute(...delivery);
        stored?.observe(delivery[0], reply.status);
        return reply;
      }]]);
      const listener = await startWebhookListener({ port: gate.port, routes, log: options.diagnostics });
      options.onPending?.(store);
      return { store, listener };
    } catch (error) {
      store.close();
      throw error;
    }
  })().catch((error: unknown) => {
    options.diagnostics(`Webhooks are off: ${error instanceof Error ? error.message : String(error)}.`);
    return undefined;
  });
  return async () => {
    stopped = true;
    const started = await running;
    if (started === undefined) return;
    options.onPending?.(undefined);
    try { await started.listener.close(); }
    finally { started.store.close(); }
  };
}

/** The secret, read through the handle the private-file check inspected; a refusal never carries the file's contents. */
async function readPrivateSecret(path: string, inspect: typeof inspectNativeFile, platform: NodeJS.Platform): Promise<string | { refused: string }> {
  const unverified = { refused: `the secret file ${path} could not be verified as private to this user` };
  let handle: Awaited<ReturnType<typeof open>>;
  try { handle = await open(path, "r"); }
  catch { return unverified; }
  try {
    const stats = await handle.stat({ bigint: true });
    const identity = platform === "win32" ? nativeHandleIdentity(stats) : { volume: stats.dev.toString(), fileId: stats.ino.toString() };
    // The native check allows group and other read on POSIX; a signing secret must not be readable by anyone else.
    if (platform !== "win32" && (stats.mode & 0o077n) !== 0n) return { refused: `the secret file ${path} is open to other users` };
    if (!isPrivateNativeReading(await inspect(path, "file"), path, identity)) return unverified;
    const secret = (await handle.readFile("utf8")).trim();
    return secret === "" || /\s/u.test(secret) ? { refused: `the secret file ${path} is empty or holds more than one line` } : secret;
  } catch {
    return unverified;
  } finally {
    await handle.close();
  }
}
