import { z } from "zod";

export const PROVIDER_SETTINGS_PATH = "/settings/providers";

const providerModeSchema = z.enum(["cli", "api"]);
const providerModesSchema = z.strictObject({
  claude: providerModeSchema,
  codex: providerModeSchema,
  muse: providerModeSchema,
  antigravity: providerModeSchema,
});

export const providerModesConfigSchema = providerModesSchema.partial().default({}).transform((modes) => ({
  claude: modes.claude ?? "cli",
  codex: modes.codex ?? "cli",
  muse: modes.muse ?? "cli",
  antigravity: modes.antigravity ?? "cli",
}) satisfies ProviderModes);

export const providerModeChangeSchema = z.strictObject({
  provider: providerModesSchema.keyof(),
  mode: providerModeSchema,
});

export type ProviderModes = z.infer<typeof providerModesSchema>;
export type ProviderModeChange = z.infer<typeof providerModeChangeSchema>;

export async function requestProviderModes({ accessToken, change, signal }: Readonly<{
  accessToken: string | undefined;
  change?: ProviderModeChange;
  signal?: AbortSignal;
}>): Promise<ProviderModes> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  if (change !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(PROVIDER_SETTINGS_PATH, {
    headers,
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
    signal: signal ?? null,
    ...(change === undefined ? {} : { method: "POST", body: JSON.stringify(change) }),
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => null) as { error?: unknown } | null)?.error;
    throw new Error(typeof error === "string" ? error : `Provider settings request failed (${response.status})`);
  }
  return providerModesSchema.parse(await response.json());
}
