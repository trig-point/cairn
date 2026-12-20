const credentialName = /(?:^|_)(?:KEY|TOKEN|SECRET)(?:_|$)|PASSWORD/u;
// Credential-shaped values are a heuristic backstop behind the key allowlist.
const credentialValue = /^(?:s[k]-|gh[pousr]_|github[_]pat_|AKI[A]|ASI[A]|eyJ)|bearer|password|secret|token/iu;
const effortValues = new Set(["default", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function isModelSettingKey(key: string): boolean {
  return /^(?:MODEL|EFFORT|POOL)_[A-Z][A-Z0-9_]*$/u.test(key) && !credentialName.test(key);
}

export function validateModelValues(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid models document");
  if (Object.keys(value).length > 512) throw new Error("invalid models document");
  const result = new Map<string, string>();
  for (const [key, entry] of Object.entries(value)) {
    if (!isModelSettingKey(key) || typeof entry !== "string" || credentialValue.test(entry)) throw new Error("invalid models entry");
    const valid = key.startsWith("EFFORT_")
      ? effortValues.has(entry)
      : key.startsWith("POOL_")
        ? /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(entry) && entry.length <= 64
        : entry !== "default" && /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/u.test(entry) && entry.length <= 128
          && !/^[A-Za-z0-9]{32,}$/u.test(entry);
    if (!valid) throw new Error("invalid models entry");
    result.set(key, entry);
  }
  return Object.fromEntries(result);
}

type FleetSettingsError = "file-missing" | "file-incomplete" | "file-unreadable" | "file-malformed" | "record-unreadable" | "record-malformed" | "record-foreign" | "apply-failed" | "observation-failed";
export type FleetSettings = Readonly<{
  family: "models";
  appliedVersion: string | null;
  pinned: readonly string[];
  recordState: "present" | "absent" | "unreadable" | "malformed" | "failed";
  freshness: "current" | "stale";
  error?: FleetSettingsError;
}>;
export type FleetDefaults = Readonly<{ family: "models"; version: string; values: Readonly<Record<string, string>> }>;

export function parseFleetDefaults(value: unknown): FleetDefaults {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid fleet defaults");
  const fields = value as Record<string, unknown>;
  if (fields.family !== "models" || typeof fields.version !== "string" || !/^[a-f0-9]{64}$/u.test(fields.version)
    || Object.keys(fields).some((key) => key !== "family" && key !== "version" && key !== "values")) throw new Error("invalid fleet defaults");
  return { family: "models", version: fields.version, values: validateModelValues(fields.values) };
}

export function parseFleetSettings(value: unknown): FleetSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid fleet settings");
  const fields = value as Record<string, unknown>;
  if (fields.family !== "models" || (fields.appliedVersion !== null && (typeof fields.appliedVersion !== "string" || !/^[a-f0-9]{64}$/u.test(fields.appliedVersion)))
    || !Array.isArray(fields.pinned) || !fields.pinned.every((key): key is string => typeof key === "string" && isModelSettingKey(key))
    || new Set(fields.pinned).size !== fields.pinned.length
    || (typeof fields.recordState !== "string" || !["present", "absent", "unreadable", "malformed", "failed"].includes(fields.recordState))
    || (fields.freshness !== "current" && fields.freshness !== "stale")
    || (fields.error !== undefined && (typeof fields.error !== "string" || !["file-missing", "file-incomplete", "file-unreadable", "file-malformed", "record-unreadable", "record-malformed", "record-foreign", "apply-failed", "observation-failed"].includes(fields.error)))) throw new Error("invalid fleet settings");
  return {
    family: "models", appliedVersion: fields.appliedVersion, pinned: fields.pinned,
    recordState: fields.recordState as FleetSettings["recordState"], freshness: fields.freshness,
    ...(fields.error === undefined ? {} : { error: fields.error as FleetSettingsError }),
  };
}
