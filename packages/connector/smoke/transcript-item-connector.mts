#!/usr/bin/env node
/**
 * The connector half of the sidecar's transcript-item-smoke.mts: a real FleetConnector process
 * serving transcript reads through the real Claude reader over a fixture Claude home, and the real
 * Codex reader over a fixture thread that answers thread/items/list as codex app-server does.
 *
 *   transcript-item-connector.mts <config path> <claude home> <codex fixture json>
 *
 * Every transcript reply frame the connector writes to its control socket is printed as
 * `reply frame <action> <outcome> <bytes>`, measured on the text handed to the socket.
 */
import { readFile } from "node:fs/promises";
import { configSchema } from "@cairn/contract/config";
import {
  AppliedPaneGeometry,
  decodeUnixSocketPath,
  HerdrDaemonClient,
  HerdrSocketFeedSource,
} from "@cairn/herdr-client";
import { FleetConnector } from "../src/connector.ts";
import { acquireNodeLock } from "../src/actions/node-lock.ts";
import { transcriptMask } from "../src/transcript/mask.ts";
import { ClaudeTranscriptReader } from "../src/transcript/claude/mapping.ts";
import type { CodexAppServerCall } from "../src/transcript/codex/app-server.ts";
import { CodexTranscriptReader } from "../src/transcript/codex/mapping.ts";
import { readMachineCredential } from "../src/uplink/credential.ts";
import { keepaliveSocketFactory, type UplinkSocketFactory } from "../src/uplink/socket.ts";

const REPLY_FRAME_LINE = "reply frame ";

type VendorEntry = Readonly<{ item: Record<string, unknown>; startedAtMs: number | null; completedAtMs: number | null }>;

/** Pages the fixture thread newest first, as codex app-server 0.158 answers thread/items/list. */
function fixtureThread(entries: readonly VendorEntry[]): (request: CodexAppServerCall) => Promise<unknown> {
  return (request) => {
    process.stdout.write(`codex fixture answered ${request.method}\n`);
    const params = request.params as Record<string, unknown>;
    if (request.method !== "thread/items/list" || params.sortDirection !== "desc") {
      return Promise.reject(new Error(`the fixture thread does not answer ${request.method}`));
    }
    const below = typeof params.cursor === "string" ? Number(params.cursor) : entries.length;
    const start = Math.max(0, below - (params.limit as number));
    return Promise.resolve({ data: entries.slice(start, below).reverse(), nextCursor: start > 0 ? String(start) : null });
  };
}

// Measures each transcript reply on the exact text the executor hands the control socket.
function measuringSocketFactory(inner: UplinkSocketFactory): UplinkSocketFactory {
  return (url, subprotocols) => {
    const socket = inner(url, subprotocols);
    return {
      isOpen: () => socket.isOpen(),
      send: (text) => {
        const frame = JSON.parse(text) as Record<string, unknown>;
        if (frame.type === "connector.action.reply" && typeof frame.action === "string" && frame.action.startsWith("transcript.")) {
          process.stdout.write(`${REPLY_FRAME_LINE}${frame.action} ${String(frame.outcome)} ${String(Buffer.byteLength(text, "utf8"))}\n`);
        }
        socket.send(text);
      },
      close: (code, reason) => socket.close(code, reason),
      terminate: () => socket.terminate(),
      bufferedBytes: () => socket.bufferedBytes(),
      onOpen: (listener) => socket.onOpen(listener),
      onMessage: (listener) => socket.onMessage(listener),
      onClose: (listener) => socket.onClose(listener),
      onUnexpectedResponse: (listener) => socket.onUnexpectedResponse(listener),
      onError: (listener) => socket.onError(listener),
    };
  };
}

async function run(configPath: string, claudeHome: string, codexFixturePath: string): Promise<void> {
  const config = configSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  const connectorConfig = config.connector;
  if (connectorConfig === undefined) {
    throw new Error("the smoke connector config has no connector section");
  }
  const credential = await readMachineCredential(connectorConfig.uplink.credentialPath);
  const onDiagnostic = (message: string, error?: unknown): void => {
    const detail = error instanceof Error ? error.message : JSON.stringify(error);
    process.stderr.write(`${message}${error === undefined ? "" : `: ${detail}`}\n`);
  };
  const daemonClient = new HerdrDaemonClient({
    nodeId: credential.nodeId,
    stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: connectorConfig.uplink.maxBudgetMilliseconds,
    maxReplyFrameBytes: connectorConfig.daemon.maxFrameBytes,
  });
  const nodeLock = await acquireNodeLock({
    stateRoot: connectorConfig.paths.stateRoot,
    nodeId: credential.nodeId,
    onCompromised: (error) => onDiagnostic("node lock compromised", error),
  });
  const { inlineClipBytes, replyFrameBytes } = connectorConfig.transcript;
  const codexEntries = JSON.parse(await readFile(codexFixturePath, "utf8")) as VendorEntry[];
  const appliedPaneGeometry = new AppliedPaneGeometry({ onDiagnostic });
  const holder: { connector: FleetConnector | undefined } = { connector: undefined };
  const connector = new FleetConnector({
    nodeLock,
    uplinkUrl: connectorConfig.uplink.url,
    credential,
    daemon: {
      clientSocketPath: decodeUnixSocketPath(connectorConfig.daemon.clientSocketUrl),
      protocolVersion: connectorConfig.daemon.protocolVersion,
      forkCommit: connectorConfig.daemon.forkCommit,
      helloTimeoutMs: connectorConfig.daemon.helloTimeoutMilliseconds,
      maxFrameBytes: connectorConfig.daemon.maxFrameBytes,
    },
    session: {
      defaultGeometry: { width: connectorConfig.session.defaultGeometryWidth, height: connectorConfig.session.defaultGeometryHeight },
      maxPendingFrames: connectorConfig.session.maxPendingFrames,
      maxPendingBytes: connectorConfig.session.maxPendingBytes,
      reobserveBudget: connectorConfig.session.reobserveBudget,
      reobserveWindowMs: connectorConfig.session.reobserveWindowMilliseconds,
      baselineTimeoutMs: connectorConfig.session.baselineTimeoutMilliseconds,
    },
    appliedPaneGeometry,
    feedSource: new HerdrSocketFeedSource({
      appliedPaneGeometry,
      nodeId: credential.nodeId,
      stateFeedUrl: config.daemon.stateFeedUrl,
      heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
      agentListTimeoutMs: config.feed.heartbeatSilenceMilliseconds - config.feed.heartbeatIntervalMilliseconds,
      retryForProcessLifetime: true,
      onDiagnostic,
      onConnectionGenerationChange: (generation) => {
        daemonClient.setFeedGeneration(generation);
        holder.connector?.daemonGenerationChanged(generation);
      },
    }),
    socketFactory: measuringSocketFactory(keepaliveSocketFactory({
      keepaliveIntervalMilliseconds: connectorConfig.uplink.keepaliveIntervalMilliseconds,
      keepaliveTimeoutMilliseconds: connectorConfig.uplink.keepaliveTimeoutMilliseconds,
      onDiagnostic,
    })),
    reconnectInitialDelayMs: connectorConfig.uplink.reconnectInitialDelayMilliseconds,
    reconnectMaxDelayMs: connectorConfig.uplink.reconnectMaxDelayMilliseconds,
    feedFirstFrameDeadlineMs: 2 * config.feed.heartbeatSilenceMilliseconds,
    onDiagnostic,
    daemonClient,
    transcript: {
      readers: {
        claude: new ClaudeTranscriptReader({ openMask: transcriptMask([]), claudeHome, inlineClipBytes, replyFrameBytes, onDiagnostic }),
        codex: new CodexTranscriptReader({
          openMask: transcriptMask([]),
          server: { call: fixtureThread(codexEntries) },
          threadListed: () => Promise.resolve(true),
          onDiagnostic,
          inlineClipBytes,
          replyFrameBytes,
        }),
      },
      inlineClipBytes,
      replyFrameBytes,
    },
  });
  holder.connector = connector;
  process.once("SIGTERM", () => {
    void connector.stop();
    process.exit(0);
  });
  connector.start();
}

const [configPath, claudeHome, codexFixturePath] = process.argv.slice(2);
if (configPath === undefined || claudeHome === undefined || codexFixturePath === undefined) {
  throw new Error("usage: transcript-item-connector.mts <config path> <claude home> <codex fixture json>");
}
await run(configPath, claudeHome, codexFixturePath);
