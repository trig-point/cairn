import { z as schema } from "zod";

import { harnessRouteFromUrl, type HarnessReading, type HarnessRoute } from "./harness.ts";

/**
 * What a CLI's parsed config says about its model route (CAI-2440). A key absent at every level is
 * not set; a key present with the wrong type or an invalid value, at any level, is unreadable.
 */
export type HarnessRouteParse =
  | Readonly<{ outcome: "not-set" }>
  | Readonly<{ outcome: "unreadable" }>
  | Readonly<{ outcome: "endpoint"; url: string }>;

const NOT_SET: HarnessRouteParse = { outcome: "not-set" };
const UNREADABLE: HarnessRouteParse = { outcome: "unreadable" };

/** Codex's own provider, the one an absent `model_provider` means: it needs no table. */
const CODEX_DEFAULT_PROVIDER = "openai";

const codexConfigSchema = schema.looseObject({
  model_provider: schema.string().optional(),
  model_providers: schema.record(schema.string(), schema.looseObject({ base_url: schema.string().optional() })).optional(),
});

const claudeSettingsSchema = schema.looseObject({
  env: schema.looseObject({ ANTHROPIC_BASE_URL: schema.string().optional() }).optional(),
});

/**
 * The route a parsed Codex config.toml gives the selected provider: `configuredProvider` when
 * Cairn's route names one, else the document's own `model_provider`. Only the routing keys are read.
 */
export function codexRouteOf(document: unknown, configuredProvider: string | undefined): HarnessRouteParse {
  const parsed = codexConfigSchema.safeParse(document);
  if (!parsed.success) return UNREADABLE;
  const provider = configuredProvider ?? parsed.data.model_provider;
  if (provider === undefined) return NOT_SET;
  const providers = parsed.data.model_providers ?? {};
  const url = Object.hasOwn(providers, provider) ? providers[provider]?.base_url : undefined;
  if (url !== undefined) return { outcome: "endpoint", url };
  return provider === CODEX_DEFAULT_PROVIDER ? NOT_SET : UNREADABLE;
}

/** The route a parsed Claude settings file gives through `env.ANTHROPIC_BASE_URL`. */
export function claudeRouteOf(document: unknown): HarnessRouteParse {
  const parsed = claudeSettingsSchema.safeParse(document);
  if (!parsed.success) return UNREADABLE;
  const url = parsed.data.env?.ANTHROPIC_BASE_URL;
  return url === undefined ? NOT_SET : { outcome: "endpoint", url };
}

/** A valid URL reads its host and port only; an invalid one is unreadable. */
export function harnessRouteReading(parse: HarnessRouteParse): HarnessReading<HarnessRoute> {
  switch (parse.outcome) {
    case "not-set": return { status: "read", value: { kind: "not-set" } };
    case "unreadable": return { status: "unknown", reason: "unparsed" };
    case "endpoint": return harnessRouteFromUrl(parse.url);
  }
}
