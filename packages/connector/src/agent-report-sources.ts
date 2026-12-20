import type { SupportedAgentKind } from "@cairn/contract";
import type { AgentReportFrame } from "@cairn/contract/fleet";

type FactKind = Extract<AgentReportFrame, { report: "fact" }>["fact"]["kind"];
type CandidateReportChannel = "status-line" | "hook" | "not-reported";

export const candidateReportSources = {
  claude: {
    model: "status-line",
    effort: "status-line",
    activity: "hook",
    blocker: "hook",
    lifecycle: "hook",
  },
  codex: {
    model: "hook",
    effort: "not-reported",
    activity: "hook",
    blocker: "hook",
    lifecycle: "hook",
  },
  muse: {
    model: "not-reported",
    effort: "not-reported",
    activity: "not-reported",
    blocker: "not-reported",
    lifecycle: "not-reported",
  },
  gemini: {
    model: "not-reported",
    effort: "not-reported",
    activity: "not-reported",
    blocker: "not-reported",
    lifecycle: "not-reported",
  },
} as const satisfies Record<SupportedAgentKind, Record<FactKind, CandidateReportChannel>>;

export function getCandidateReportSource(
  agentKind: SupportedAgentKind,
  factKind: FactKind,
): CandidateReportChannel {
  return candidateReportSources[agentKind][factKind];
}
