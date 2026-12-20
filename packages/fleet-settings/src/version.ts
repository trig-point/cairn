import { createHash } from "node:crypto";

export function modelDefaultsVersion(values: Readonly<Record<string, string>>): string {
  const canonical = Object.keys(values).sort().map((key) => [key, values[key]]);
  return createHash("sha256").update(JSON.stringify({ family: "models", values: canonical })).digest("hex");
}
