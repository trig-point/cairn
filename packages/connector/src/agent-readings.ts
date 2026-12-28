import { homedir } from "node:os";
import { join } from "node:path";
import type { RawFeedEvent } from "@cairn/contract/fleet";
import { claudeTranscriptReaderFromConfig, resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { hasClaudeProfileSession } from "./claude-profile-launch.ts";
import { readClaudeSessionLaunch, readClaudeSessionVersion } from "./claude-session-launch.ts";
import { readClaudeSettingsLaunch } from "./claude-settings-launch.ts";
import { readGeminiSessionLaunch, readGeminiSessionVersion, readGeminiSettingsLaunch } from "./gemini-session-launch.ts";
import { readMuseSessionLaunch, readMuseSessionVersion } from "./muse-session-launch.ts";
import { claudeSettingsBypass, LaunchReadback } from "./launch-readback.ts";
import type { AgentRoutesConfig } from "./launch-routes.ts";
import { claudeSettingsDirectory } from "./model-gateway/claude-settings-files.ts";
import { gatewayRouteDirectories } from "./model-gateway/launch-route.ts";
import { claudeRefusesHomeFolder } from "./trust/claude-trust.ts";
import { CodexPermissionModeReader, LivePermissionModeReader } from "./live-permission-mode.ts";
import { resolveCodexHome, type CodexAppServerClient } from "./transcript/codex/app-server.ts";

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

/** Identities come before the roster merge, which resolves a parent by its bound Cairn agent ID (CAI-2035). */
export function stampAgentReadings(event: RawFeedEvent, readings: AgentReadings): RawFeedEvent {
  const order = [
    readings.unroutedGemini, readings.identities, readings.laneTickets, readings.paidPanes, readings.dispatchRoster, readings.parentLinks,
    readings.launchReadback, readings.claudeSessionStatus, readings.livePermissionMode, readings.slashCommands, readings.activeRuns,
  ];
  return order.reduce((stamped, reading) => reading?.apply(stamped) ?? stamped, event);
}

export function createPaneReaders(options: Readonly<{
  transcript: Parameters<typeof claudeTranscriptReaderFromConfig>[0] & Readonly<{ codexHome?: string | undefined }>;
  stateRoot: string;
  nodeId: string;
  spawnRoot: string | undefined;
  agentRoutes: AgentRoutesConfig | undefined;
  claudeReader: Readonly<{ readPermissionMode: ReturnType<typeof claudeTranscriptReaderFromConfig>["readPermissionMode"] }>;
  /** Undefined where no session files are read; a Claude live mode is then sent whatever its age. */
  claudeProcesses: Readonly<{ processStartedAt: (sessionId: string) => Promise<number | undefined> }> | undefined;
  /** Undefined reads no Codex live mode. */
  codexServer: CodexAppServerClient | undefined;
  readProcessInfo: (paneId: string) => Promise<unknown>;
  onDiagnostic: (message: string, error?: unknown) => void;
}>): Readonly<{ launchReadback: LaunchReadback; livePermissionMode: LivePermissionModeReader; paidPanes: PaidPaneReader }> {
  const { transcript, readProcessInfo, onDiagnostic } = options;
  const claudeHome = resolveClaudeHome(transcript.claudeHome, process.env, homedir()).path;
  const geminiHome = join(homedir(), ".gemini", "antigravity-cli");
  // The folder Muse picks from this environment, the same default the Muse proof reads.
  const museHome = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "muse");
  const gateway = gatewayRouteDirectories(options.stateRoot);
  const operatorFile = options.agentRoutes?.claude?.settingsFile;
  return {
    paidPanes: new PaidPaneReader({ conversations: paidConversationsPath(options.stateRoot),
      readProcessInfo, onDiagnostic: (message) => onDiagnostic(message) }),
    launchReadback: new LaunchReadback({
      cairnSettings: [gateway.connector, gateway.profile, claudeSettingsDirectory(options.stateRoot),
        ...(operatorFile === undefined ? [] : [operatorFile])],
      readHomeFolder: (cwd) => claudeRefusesHomeFolder(cwd, options.spawnRoot, homedir()),
      readProcessInfo,
      readProfilePin: (sessionId) => hasClaudeProfileSession(options.stateRoot, options.nodeId, sessionId),
      readSessionLaunch: (target) => readClaudeSessionLaunch(target, { claudeHome }),
      readSessionVersion: (target) => readClaudeSessionVersion(target, { claudeHome }),
      readSettingsLaunch: (target) => readClaudeSettingsLaunch(target, { claudeHome, onDiagnostic }),
      readGeminiSessionLaunch: (target) => readGeminiSessionLaunch(target, { geminiHome }),
      readGeminiSessionVersion: (target) => readGeminiSessionVersion(target, { geminiHome }),
      readGeminiSettingsLaunch: (target) => readGeminiSettingsLaunch(target, { geminiHome, onDiagnostic }),
      readMuseSessionLaunch: (target) => readMuseSessionLaunch(target, { museHome }),
      readMuseSessionVersion: (target) => readMuseSessionVersion(target, { museHome }),
      onDiagnostic,
    }),
    livePermissionMode: new LivePermissionModeReader({
      readClaude: async (sessionId, startedAt) => await options.claudeReader.readPermissionMode(sessionId,
        startedAt ?? await options.claudeProcesses?.processStartedAt(sessionId)),
      readClaudeSettingsBypass: async (argv, cwd) => await claudeSettingsBypass(argv, cwd, { claudeHome, onDiagnostic }),
      codex: options.codexServer === undefined ? undefined
        : new CodexPermissionModeReader(options.codexServer, resolveCodexHome(transcript.codexHome, process.env, homedir()).path),
      readGeminiProcessInfo: readProcessInfo,
      onDiagnostic,
    }),
  };
}
