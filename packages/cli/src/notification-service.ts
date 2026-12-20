import type { ServiceSpec } from "@cairn/host-service";

export function isNotificationService(spec: ServiceSpec): boolean {
  return spec.arguments[0]?.replaceAll("\\", "/").endsWith("/packages/notify/dist/bin.js") === true;
}
