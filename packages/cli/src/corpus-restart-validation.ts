import { join } from "node:path";

type RestartRefusal = Readonly<{ ok: false; exitCode: 1; stage: string; reason: string }>;
export type RestartResult<Value> = Readonly<{ ok: true; value: Value }> | RestartRefusal;

class RestartValidationError extends Error {}

export function requireRestart(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RestartValidationError(reason);
}

export function restartResult<Value>(stage: string, read: () => Value): RestartResult<Value> {
  try { return { ok: true, value: read() }; }
  catch (error) {
    if (!(error instanceof RestartValidationError)) throw error;
    return { ok: false, exitCode: 1, stage, reason: error.message };
  }
}

export function restartObject(value: unknown): Record<string, unknown> {
  requireRestart(value !== null && typeof value === "object" && !Array.isArray(value), "Expected an object");
  return value as Record<string, unknown>;
}

export function restartText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0");
}

export function restartInteger(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

export function restartStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(restartText);
}

export function restartKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  requireRestart(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), "Receipt fields differ");
}

export function corpusDaemonEndpoint(namespace: string): string {
  return join(namespace, ["mcp-mux-muxd", "ctl", "sock"].join("."));
}
