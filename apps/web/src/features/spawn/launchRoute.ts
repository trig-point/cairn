import { PRODUCT_NAME } from "@cairn/contract/config-values";
import {
  LAUNCH_ENVIRONMENT_STALE_AFTER_MILLISECONDS,
  SUPPORTED_AGENT_KINDS,
  isGrokAccount,
  type SupportedAgentKind,
} from "@cairn/contract";
import { startRefusalDisplay, GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS } from "@cairn/contract/fleet";

import type { MachineFeed, MachineLaunchEnvironment } from "../../shared/fleet/model.ts";
import type { SpawnRouteOffer } from "./state.ts";

type LaunchRouteState = "cli-login" | "configured" | "unusable" | "unknown";
type ApiKeyState = "per-token" | "not-set" | "could-not-check" | "unknown";

/** One label-and-value line of the spawn form; `detail` is the label's tooltip. */
export type RouteLine = Readonly<{ value: string; detail: string }>;

/** What the spawn form states before anything is sent: the machine's route, its billing, and the key. */
export type LaunchRouteView = Readonly<{
  routeState: LaunchRouteState;
  route: RouteLine;
  billing: RouteLine;
  /** Claude Code only: ANTHROPIC_API_KEY moves it to per-token billing, and Codex never reads it. */
  apiKey: (RouteLine & Readonly<{ state: ApiKeyState }>) | null;
  /** Set when the sidecar would refuse the spawn, so the form does not offer it. */
  refusal: string | null;
}>;

const CLI_NAMES: Readonly<Record<SupportedAgentKind, string>> = { claude: "Claude Code", codex: "Codex", muse: "Muse Code", gemini: "Gemini" };

const HOUR_MILLISECONDS = 60 * 60 * 1000;

const PER_TOKEN_BILLING = "Per token (ANTHROPIC_API_KEY set)";

function supportedKind(kind: string): SupportedAgentKind | undefined {
  return SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
}

function staleHours(environment: MachineLaunchEnvironment): number | null {
  const age = environment.observedAgeMilliseconds;
  if (age === undefined || age <= LAUNCH_ENVIRONMENT_STALE_AFTER_MILLISECONDS) {
    return null;
  }
  return Math.floor(age / HOUR_MILLISECONDS);
}

function apiKeyLine(
  state: ApiKeyState,
  value: string,
  detail: string,
  machine: string,
  environment: MachineLaunchEnvironment,
): NonNullable<LaunchRouteView["apiKey"]> {
  const hours = staleHours(environment);
  if (hours === null) {
    return { state, value, detail };
  }
  return {
    state,
    value: `${value} (checked ${String(hours)}h ago)`,
    detail: `${detail} Checked about ${String(hours)} hours before ${machine}'s latest report.`,
  };
}

function apiKeyView(machine: string, environment: MachineLaunchEnvironment | undefined): LaunchRouteView["apiKey"] {
  if (environment === undefined) {
    return {
      state: "unknown",
      value: "Not reported",
      detail: `${machine} has not reported this for a fresh pane.`,
    };
  }
  const baseline = environment.anthropicApiKey;
  switch (baseline.status) {
    case "present":
      return apiKeyLine("per-token", "Set", `A fresh pane on ${machine} has it set.`, machine, environment);
    case "absent":
      return apiKeyLine("not-set", "Not set", `A fresh pane on ${machine} does not have it set.`, machine, environment);
    case "could-not-check":
      return apiKeyLine(
        "could-not-check",
        "Not checked",
        `The check on ${machine} did not run (${baseline.reason}).`,
        machine,
        environment,
      );
  }
}

// Without a Cairn route, the pane's own environment decides who pays: a set key moves Claude Code
// to per-token billing, so the login account is named only when the machine reported the key absent.
function cliLoginBilling(machine: string, cli: string, environment: MachineLaunchEnvironment | undefined, keyApplies: boolean): RouteLine {
  const baseline = environment?.anthropicApiKey;
  if (!keyApplies || baseline?.status === "absent") {
    return { value: "Login account", detail: `Bills to the account ${machine}'s ${cli} login uses.` };
  }
  if (baseline?.status === "present") {
    return { value: PER_TOKEN_BILLING, detail: "Claude Code bills through the key, not the login's account." };
  }
  return { value: "Unknown", detail: "Per token if ANTHROPIC_API_KEY turns out to be set." };
}

function geminiRefusalSentence(kind: SupportedAgentKind, reason: string): string | undefined {
  const sentences = kind === "gemini" ? GEMINI_GATEWAY_REFUSALS : kind === "muse" ? MUSE_GATEWAY_REFUSALS : undefined;
  return sentences !== undefined && Object.hasOwn(sentences, reason) ? startRefusalDisplay(sentences[reason as keyof typeof sentences]) : undefined;
}

/** Null until both a machine and a supported CLI are chosen, and for a resumed Gemini conversation, which keeps its own route. */
export function launchRouteView(kind: string, machineFeed: MachineFeed | undefined, resumeSessionId?: string): LaunchRouteView | null {
  const agentKind = supportedKind(kind);
  if (agentKind === undefined || machineFeed === undefined || (agentKind === "gemini" && resumeSessionId !== undefined)) {
    return null;
  }
  const machine = machineFeed.machine;
  const cli = CLI_NAMES[agentKind];
  const apiKey = agentKind === "claude" ? apiKeyView(machine, machineFeed.launchEnvironment) : null;
  const read = machineFeed.launchRoutes?.[agentKind];
  // Muse starts only through the gateway, so no route is a missing route, never the CLI's own login.
  const reported = agentKind === "muse" && read?.route === "none" ? { route: "unusable" as const, reason: "route-missing" as const } : read;
  if (reported === undefined) {
    return {
      routeState: "unknown",
      route: { value: "Not reported", detail: `${machine} has not reported its ${cli} route.` },
      billing: { value: "Unknown", detail: `Unknown until ${machine} reports its route.` },
      apiKey,
      refusal: null,
    };
  }
  switch (reported.route) {
    case "none":
      return {
        routeState: "cli-login",
        route: { value: agentKind === "gemini" ? "Own sign-in" : "CLI login", detail: `${machine}'s own ${cli} login, settings and shell apply.` },
        billing: cliLoginBilling(machine, cli, machineFeed.launchEnvironment, agentKind === "claude"),
        apiKey,
        refusal: null,
      };
    case "configured":
      return {
        routeState: "configured",
        route: { value: agentKind === "gemini" || agentKind === "muse" ? "Gateway" : reported.label, detail: `${machine} launches ${cli} through this route.` },
        billing: { value: "Route account", detail: "Bills to the account behind the route." },
        apiKey,
        refusal: null,
      };
    case "unusable": {
      const sentence = geminiRefusalSentence(agentKind, reported.reason);
      return {
        routeState: "unusable",
        route: { value: sentence === undefined ? `Unusable (${reported.reason})` : `Unusable: ${sentence}`, detail: `${machine} reported this route as unusable.` },
        billing: { value: "None", detail: `${PRODUCT_NAME} will not fall back to the CLI login.` },
        apiKey,
        refusal: sentence ?? `${machine}'s route for ${cli} is unusable (${reported.reason}). Nothing was created.`,
      };
    }
  }
}

export function offeredLaunchRoute(offer: SpawnRouteOffer, machineFeed: MachineFeed | undefined): LaunchRouteView {
  const live = machineFeed?.feed === "live" ? machineFeed : undefined;
  const preview = launchRouteView(offer.kind, live);
  // The word shown can differ from the label the machine reports, so the offer is compared with the report.
  const agentKind = supportedKind(offer.kind);
  const reported = agentKind === undefined ? undefined : live?.launchRoutes?.[agentKind];
  const matches = preview?.routeState === "cli-login" && offer.route.label === "Own login"
    || preview?.routeState === "configured" && reported?.route === "configured" && offer.route.label === reported.label;
  const view: LaunchRouteView = matches ? { ...preview, route: { ...preview.route, value: offer.route.label } } : {
    routeState: "unknown",
    route: { value: offer.route.label, detail: `Route offered by ${offer.nodeId}.` },
    billing: { value: "Unknown", detail: "Billing was not reported for the offered route." },
    apiKey: preview?.apiKey ?? null,
    refusal: null,
  };
  return offer.paidKey === undefined ? view
    : isGrokAccount(offer.paidKey)
      ? { ...view, billing: { value: "Grok account", detail: "Grok sends your conversation to xAI." } }
      : { ...view, billing: { value: `Paid key: ${offer.paidKey}`, detail: "Bills to this key in Settings." } };
}
