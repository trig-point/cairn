import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveNotificationLockPath, type CairnConfig, type NotificationConfig, type NotificationSettings } from "@cairn/contract/config";
import { DeliveryQueue, ntfyPublisher, type Publisher } from "./delivery.ts";
import { startNotificationListener } from "./listener.ts";
import { createNotificationLog, type LogNotification } from "./log.ts";
import { inside, physicalPath } from "./paths.ts";
import { NotificationStore, acquireNotificationLock } from "./store.ts";

export function localNotificationConfig(config: CairnConfig): NotificationConfig {
  const reading = config.notifications;
  if (reading === undefined) throw new Error("notifications-not-configured");
  if (reading.kind === "invalid") throw new Error(reading.reason);
  if (reading.config.hostNodeId !== config.daemon.nodeId) throw new Error("notification-host-mismatch");
  const planePorts = [config.sidecar.port, config.sidecar.fleet?.uplink?.port, config.connector?.uplink?.port];
  if (planePorts.includes(reading.config.port)) {
    throw new Error("notification-port-conflict");
  }
  for (const governedPath of [config.paths.corpusRoot, config.paths.sessionRoot]) {
    if (governedPath !== undefined && overlaps(governedPath, reading.config.stateDirectory)) {
      throw new Error("notification-state-path-conflict");
    }
  }
  return reading.config;
}

export async function startNotificationWorker(config: NotificationSettings, options: Readonly<{
  lockPath?: string;
  publish?: Publisher;
  log?: LogNotification;
  onFailure?: () => void;
}> = {}): Promise<Readonly<{ port: number; close: () => Promise<void> }>> {
  const releaseLock = acquireNotificationLock(options.lockPath ?? resolveNotificationLockPath());
  let store: NotificationStore | undefined;
  let deliveries: DeliveryQueue | undefined;
  try {
    mkdirSync(config.stateDirectory, { recursive: true, mode: 0o700 });
    store = new NotificationStore(join(config.stateDirectory, "notifications.db"));
    const log = options.log ?? createNotificationLog(join(config.stateDirectory, "notifications.log"));
    deliveries = new DeliveryQueue(store, options.publish ?? ntfyPublisher(config), log, undefined, () => {
      options.onFailure?.();
      void closeWorker().catch(() => undefined);
    });
    const queue = deliveries;
    const listener = await startNotificationListener({ config, store, log, wake: () => queue.wake() });
    let closing: Promise<void> | undefined;
    const closeWorker = () => {
      closing ??= (async () => {
        await listener.close();
        await queue.close();
        store?.close();
        releaseLock();
      })();
      return closing;
    };
    queue.wake();
    return { port: listener.port, close: closeWorker };
  } catch (error) { store?.close(); releaseLock(); throw error; }
}

function overlaps(first: string, second: string): boolean {
  const firstPath = physicalPath(first, "notification-state-path-conflict");
  const secondPath = physicalPath(second, "notification-state-path-conflict");
  return inside(firstPath, secondPath) || inside(secondPath, firstPath);
}
