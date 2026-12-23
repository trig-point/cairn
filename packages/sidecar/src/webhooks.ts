import { open } from "node:fs/promises";
import { webhookSettingsSchema, type CairnConfig } from "@cairn/contract/config";
import { hostListenerPorts } from "@cairn/contract/install-config";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";
import { LINEAR_WEBHOOK_SENDER, linearWebhookRoute, type TrackedProject } from "./linear-webhook.ts";
import { startWebhookListener } from "./webhook-listener.ts";
import { WebhookStore } from "./webhook-store.ts";

type LinearSettings = NonNullable<ReturnType<typeof webhookSettingsSchema.parse>["linear"]>;
/** Off with no reason means nothing is configured, so there is nothing to report. */
export type WebhookGate =
  | Readonly<{ on: true; port: number; linear: LinearSettings; secret: string }>
  | Readonly<{ on: false; reason?: string }>;

/**
 * Decides once, before any listener opens, whether webhooks run. The block is read apart from the root config, its port
 * may not be any port the config declares, and the secret file must be private to this user.
 */
export async function webhookGate(config: CairnConfig, inspect = inspectNativeFile, platform = process.platform,
  connected: (connectionId: string) => boolean | undefined = (connectionId) => Object.hasOwn(config.sidecar.linear?.connections ?? {}, connectionId)): Promise<WebhookGate> {
  if (config.sidecar.webhooks === undefined) return { on: false };
  const reading = webhookSettingsSchema.safeParse(config.sidecar.webhooks);
  if (!reading.success) {
    const paths = new Set(reading.error.issues.map((issue) => ["sidecar", "webhooks", ...issue.path.map(String)].join(".")));
    return { on: false, reason: `invalid settings at ${[...paths].join(", ")}` };
  }
  const { port, linear } = reading.data;
  if (linear === undefined) return { on: false };
  const ports = hostListenerPorts(config, {
    gatewayMachine: config.modelRelay?.gatewayNodeId === config.daemon.nodeId,
    notificationsPort: config.notifications?.kind === "configured" ? config.notifications.config.port : undefined,
  });
  if (ports.includes(port)) return { on: false, reason: `port ${port} is already configured for another listener` };
  if (connected(linear.connectionId) === false) return { on: false, reason: `no Linear connection is named ${linear.connectionId}` };
  const secret = await readPrivateSecret(linear.secretPath, inspect, platform);
  return typeof secret === "string" ? { on: true, port, linear, secret } : { on: false, reason: secret.refused };
}

/**
 * Opens the store and the listener, with one route per configured sender, only after the gate says on. Nothing else in
 * the sidecar reads the webhook settings. A failure at any step is reported once and leaves webhooks off.
 */
export function startWebhooks(options: Readonly<{
  config: CairnConfig;
  statePath: string;
  tracked: () => readonly TrackedProject[] | undefined;
  diagnostics: (message: unknown) => void;
  inspect?: typeof inspectNativeFile;
  /** Whether a Linear connection has this name now, or undefined while that is not known yet; asked at startup and for every delivery. */
  connected?: (connectionId: string) => boolean | undefined;
  /** Called with the store once webhooks run and after each accepted delivery, then with undefined before the store closes. */
  onPending?: (store: WebhookStore | undefined) => void;
}>): () => Promise<void> {
  let stopped = false;
  const running = (async () => {
    const gate = await webhookGate(options.config, options.inspect, undefined, options.connected);
    if (!gate.on) {
      if (gate.reason !== undefined) options.diagnostics(`Webhooks are off: ${gate.reason}.`);
      return undefined;
    }
    if (stopped) return undefined;
    const store = WebhookStore.open(`${options.statePath}.webhooks`);
    try {
      const routes = new Map([[`/${LINEAR_WEBHOOK_SENDER}`, linearWebhookRoute({ ...gate.linear, secret: gate.secret, store, tracked: options.tracked,
        ...(options.connected === undefined ? {} : { connected: options.connected }), onAccepted: () => { if (!stopped) options.onPending?.(store); } })]]);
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
