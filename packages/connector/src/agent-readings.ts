import { homedir } from "node:os";
import { join } from "node:path";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { claudeTranscriptReaderFromConfig, resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { hasClaudeProfileSession } from "./claude-profile-launch.ts";
import { readClaudeSessionLaunch, readClaudeSessionVersion } from "./claude-session-launch.ts";
import { readClaudeSettingsLaunch } from "./claude-settings-launch.ts";
import { readGeminiSessionLaunch, readGeminiSessionVersion, readGeminiSettingsLaunch } from "./gemini-session-launch.ts";
import { museSessionLaunchReader, readMuseSessionVersion, resolveMuseHome } from "./muse-session-launch.ts";
import { SESSION_READ_LIMIT_MS } from "./session-settings.ts";
import { claudeSettingsBypass, LaunchReadback, type LaunchReadbackOptions } from "./launch-readback.ts";
import type { AgentRoutesConfig } from "./launch-routes.ts";
import { claudeSettingsDirectory } from "./model-gateway/claude-settings-files.ts";
import { gatewayRouteDirectories } from "./model-gateway/launch-route.ts";
import { claudeRefusesHomeFolder } from "./trust/claude-trust.ts";
import { CodexPermissionModeReader, LivePermissionModeReader } from "./live-permission-mode.ts";
import { resolveCodexHome, type CodexAppServerClient } from "./transcript/codex/app-server.ts";

import type { OpenMask } from "./transcript/mask.ts";
import { PaidPaneReader } from "./model-gateway/paid-panes.ts";
import { paidConversationsPath } from "./paid-conversations.ts";

type Stamp = Readonly<{ apply: (event: RawFeedEvent) => RawFeedEvent }>;

// Every key is required, so a caller with no source for a reading has to say so.
export type AgentReadings = Readonly<{
  unroutedGemini: Stamp | undefined;
  identities: Stamp | undefined;
  laneTickets: Stamp | undefined;
  paidPanes: Stamp | undefined;
  dispatchRoster: Stamp | undefined;
  parentLinks: Stamp | undefined;
  launchReadback: Stamp | undefined;
  claudeSessionStatus: Stamp | undefined;
  livePermissionMode: Stamp | undefined;
  slashCommands: Stamp | undefined;
  activeRuns: Stamp | undefined;
}>;

export function agyHome(): string {
  return join(homedir(), ".gemini", "antigravity-cli");
}

/** Identities come before the roster merge, which resolves a parent by its bound Cairn agent ID (CAI-2035). */
export function stampAgentReadings(event: RawFeedEvent, readings: AgentReadings): RawFeedEvent {
  const order = [
    readings.unroutedGemini, readings.identities, readings.laneTickets, readings.paidPanes, readings.dispatchRoster, readings.parentLinks,
    readings.launchReadback, readings.claudeSessionStatus, readings.livePermissionMode, readings.slashCommands, readings.activeRuns,
  ];
  return order.reduce((stamped, reading) => reading?.apply(stamped) ?? stamped, event);
}

export function createPaneReaders(options: Readonly<{
  transcript: Parameters<typeof claudeTranscriptReaderFromConfig>[0] & Readonly<{ codexHome?: string | undefined; geminiHome?: string | undefined }>;
  stateRoot: string;
  nodeId: string;
  spawnRoot: string | undefined;
  agentRoutes: AgentRoutesConfig | undefined;
  claudeReader: Readonly<{ readLive: ReturnType<typeof claudeTranscriptReaderFromConfig>["readLive"] }>;
  /** Masks an API error's text in a Codex file; without it only known key shapes are masked. */
  openMask: OpenMask | undefined;
  /** Undefined where no session files are read; a Claude live mode is then sent whatever its age. */
  claudeProcesses: Readonly<{ processStartedAt: (sessionId: string) => Promise<number | undefined> }> | undefined;
  /** Undefined finds a Codex session's file by its ID. */
  codexServer: CodexAppServerClient | undefined;
  codexOffersFast?: (model: string) => boolean;
  readProcessStartedAt?: LaunchReadbackOptions["readProcessStartedAt"];
  readProcessInfo: (paneId: string) => Promise<unknown>;
  onDiagnostic: (message: string, error?: unknown) => void;
  /** Whether this process reads Muse conversations: a Mac does. */
  readMuse: boolean;
}>): Readonly<{ launchReadback: LaunchReadback; livePermissionMode: LivePermissionModeReader; paidPanes: PaidPaneReader }> {
  const { transcript, readProcessInfo, onDiagnostic } = options;
  const claudeHome = resolveClaudeHome(transcript.claudeHome, process.env, homedir()).path;
  const geminiHome = transcript.geminiHome ?? agyHome();
  const museHome = resolveMuseHome();
  const gateway = gatewayRouteDirectories(options.stateRoot);
  const operatorFile = options.agentRoutes?.claude?.settingsFile;
  const codex = new CodexPermissionModeReader(options.codexServer, resolveCodexHome(transcript.codexHome, process.env, homedir()).path,
    options.openMask, options.codexOffersFast, { onDiagnostic });
  const readMuseMode = museSessionLaunchReader({ museHome, limit: () => AbortSignal.timeout(SESSION_READ_LIMIT_MS), seeks: "mode" });
  return {
    paidPanes: new PaidPaneReader({ conversations: paidConversationsPath(options.stateRoot),
      readProcessInfo, onDiagnostic: (message) => onDiagnostic(message) }),
    launchReadback: new LaunchReadback({
      cairnSettings: [gateway.connector, gateway.profile, claudeSettingsDirectory(options.stateRoot),
        ...(operatorFile === undefined ? [] : [operatorFile])],
      readHomeFolder: (cwd) => claudeRefusesHomeFolder(cwd, options.spawnRoot, homedir()),
      readProcessInfo,
      readProfilePin: (sessionId) => hasClaudeProfileSession(options.stateRoot, options.nodeId, sessionId),
      readSessionLaunch: (target, since) => readClaudeSessionLaunch(target, { claudeHome, ...(since === undefined ? {} : { since }) }),
      readSessionVersion: (target) => readClaudeSessionVersion(target, { claudeHome }),
      readSettingsLaunch: (target) => readClaudeSettingsLaunch(target, { claudeHome, onDiagnostic }),
      readGeminiSessionLaunch: (target) => readGeminiSessionLaunch(target, { geminiHome, includeAnswerTime: true }),
      readGeminiSessionVersion: (target) => readGeminiSessionVersion(target, { geminiHome }),
      ...(options.readProcessStartedAt === undefined ? {} : { readProcessStartedAt: options.readProcessStartedAt }),
      readGeminiSettingsLaunch: (target) => readGeminiSettingsLaunch(target, { geminiHome, onDiagnostic }),
      readCodexAsked: (sessionId) => sessionId === undefined ? undefined : codex.asked(sessionId),
      readMuseSessionLaunch: museSessionLaunchReader({ museHome, limit: () => AbortSignal.timeout(SESSION_READ_LIMIT_MS) }),
      readMuseSessionVersion: (target) => readMuseSessionVersion(target, { museHome }),
      onDiagnostic,
    }),
    livePermissionMode: new LivePermissionModeReader({
      readClaude: async (sessionId, startedAt) => await options.claudeReader.readLive(sessionId,
        startedAt ?? await options.claudeProcesses?.processStartedAt(sessionId)),
      readClaudeSettingsBypass: async (argv, cwd) => await claudeSettingsBypass(argv, cwd, { claudeHome, onDiagnostic }),
      codex,
      ...(options.readMuse ? { readMuse: async (sessionId: string) => {
        const { mode } = await readMuseMode({ sessionId });
        return mode === "unread" ? undefined : mode;
      } } : {}),
      readGeminiProcessInfo: readProcessInfo,
      onDiagnostic,
    }),
  };
}
