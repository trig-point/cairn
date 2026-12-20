import { RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";

export function effectiveMemberConfigText(config: CairnConfigInput, configPath: string): string {
  // Existing member service digests depend on insertion-order serialization.
  return serializeConfig(config, configPath);
}

export function parseEffectiveMemberConfigText(text: string, configPath: string): string {
  const raw: unknown = JSON.parse(text);
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) delete (raw as Record<string, unknown>)[RETIRED_AGENT_CREDENTIALS_KEY];
  return effectiveMemberConfigText(raw as CairnConfigInput, configPath);
}

export function renderMemberConfig(config: CairnConfigInput, priorText: string | undefined, configPath: string): string {
  const effectiveText = serializeConfig(config, configPath);
  if (priorText === undefined) return effectiveText;
  const spans = retiredMemberValueSpans(priorText);
  if (spans.length === 0) return effectiveText;
  if (spans.length !== 1) throw new SyntaxError("member-config-invalid: retired key appears twice");
  if (effectiveMemberConfigText(config, configPath) === parseEffectiveMemberConfigText(priorText, configPath)) return priorText;
  const span = spans[0]!;
  const member = `"${RETIRED_AGENT_CREDENTIALS_KEY}": ${priorText.slice(span.start, span.end)}`;
  return `${effectiveText.slice(0, -2).trimEnd()},\n  ${member}\n}\n`;
}
