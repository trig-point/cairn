import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isAbsolute } from "node:path";
import { standaloneNotificationConfigSchema, type NotificationSettings } from "@cairn/contract/config";
import { inside, physicalPath } from "./paths.ts";
import { startNotificationWorker } from "./worker.ts";

export const STANDALONE_FAILURES: ReadonlySet<string> = new Set([
  "standalone-config-path-invalid", "standalone-config-missing", "standalone-config-unreadable", "standalone-config-empty",
  "standalone-config-malformed", "standalone-config-has-host-node-id", "standalone-config-invalid", "standalone-state-root-invalid",
  "notification-bind-address-unavailable", "notification-state-path-outside-root", "notification-port-in-use",
]);

/** Reads only the standalone file. A failure names its reason and never falls back to the plane config. */
export function readStandaloneNotificationConfig(path: string | undefined): NotificationSettings {
  if (path === undefined || !isAbsolute(path)) throw new Error("standalone-config-path-invalid");
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "standalone-config-missing" : "standalone-config-unreadable", { cause: error });
  }
  if (text.trim() === "") throw new Error("standalone-config-empty");
  let input: unknown;
  try { input = JSON.parse(text); } catch { throw new Error("standalone-config-malformed"); }
  // A pasted plane block keeps its placement field; naming it says why the file was refused.
  if (typeof input === "object" && input !== null && Object.hasOwn(input, "hostNodeId")) {
    throw new Error("standalone-config-has-host-node-id");
  }
  const reading = standaloneNotificationConfigSchema.safeParse(input);
  if (!reading.success) throw new Error("standalone-config-invalid");
  return reading.data;
}

/** The standalone stand-ins for the plane's host, port and governed-path checks, run before any event is accepted. */
export function checkStandalonePlacement(settings: NotificationSettings, stateRoot: string | undefined,
  localAddresses: readonly string[] = localIpv4Addresses()): void {
  if (stateRoot === undefined || !isAbsolute(stateRoot)) throw new Error("standalone-state-root-invalid");
  if (!localAddresses.includes(settings.bindHost)) throw new Error("notification-bind-address-unavailable");
  const root = physicalPath(stateRoot, "notification-state-path-outside-root");
  if (!inside(root, physicalPath(settings.stateDirectory, "notification-state-path-outside-root"))) {
    throw new Error("notification-state-path-outside-root");
  }
}

export async function startStandaloneNotificationWorker(settings: NotificationSettings,
  options: Parameters<typeof startNotificationWorker>[1] = {}): ReturnType<typeof startNotificationWorker> {
  try { return await startNotificationWorker(settings, options); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") throw new Error("notification-port-in-use", { cause: error });
    if (code === "EADDRNOTAVAIL") throw new Error("notification-bind-address-unavailable", { cause: error });
    throw error;
  }
}

function localIpv4Addresses(): string[] {
  return Object.values(networkInterfaces()).flat().flatMap((address) => address?.family === "IPv4" ? [address.address] : []);
}
