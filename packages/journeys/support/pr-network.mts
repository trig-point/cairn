import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, WebSocketRoute } from "playwright";
import {
  parseClientMessage, parseServerMessage, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN,
  PROVIDER_ACCOUNTS_PATH, providerAccountsRequestSchema, providerAccountsResultSchema,
  SIDECAR_WEBSOCKET_PATH, type AgentStateMessage, type ClientMessage, type ServerMessage,
  type CorpusInboxListingMessage,
} from "@cairn/contract";

export const PR_ORIGIN = `https://${["cairn", "test"].join(".")}`;
const dist = fileURLToPath(new URL("../../../apps/web/dist/", import.meta.url));
const nodeId = "pr-machine";
const fixtureTime = "2026-11-01T12:00:00.000Z";
const documentPath = "pr-document.md";
const documentBody = "# PR document\n\nThe mocked MCP write reached the corpus.\n";
const contentTypes = new Map([
  [".html", "text/html"], [".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"], [".png", "image/png"], [".ico", "image/x-icon"],
]);

function isClaudeList(body: string | null): boolean {
  const request = providerAccountsRequestSchema.safeParse(JSON.parse(body ?? "null"));
  return request.success && request.data.op === "list" && request.data.balancer === "claude";
}

export function encodeReply(reply: ServerMessage): string {
  return JSON.stringify(parseServerMessage(reply));
}

type LiveLane = AgentStateMessage & { sessionId: string };

function replyEntry<Type extends ClientMessage["type"]>(
  type: Type, reply: (request: Extract<ClientMessage, { type: Type }>, lane: LiveLane | undefined) => void, requiresLane = false,
): readonly [ClientMessage["type"], { reply: (request: ClientMessage, lane: LiveLane | undefined) => void; requiresLane: boolean }] {
  return [type, { reply: (request, lane) => reply(request as Extract<ClientMessage, { type: Type }>, lane), requiresLane }];
}

export class PrNetwork {
  readonly requests: ClientMessage[] = [];
  readonly failures: string[] = [];
  private readonly sockets = new Set<WebSocketRoute>();
  private readonly lanes: LiveLane[] = [];
  private readonly prompted = new Set<string>();
  private nextLane = 1;
  private promoted = false;
  private entries: CorpusInboxListingMessage["entries"] = [];

  async install(page: Page): Promise<void> {
    page.on("pageerror", error => this.failures.push(error.message));
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (route.request().method() === "POST" && url.href === `${PR_ORIGIN}${PROVIDER_ACCOUNTS_PATH}`
        && isClaudeList(route.request().postData())) {
        await route.fulfill({ json: providerAccountsResultSchema.parse({ status: "available", observedAt: fixtureTime, accounts: [] }) });
        return;
      }
      const asset = url.pathname === "/" || extname(url.pathname) === "" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      const path = resolve(dist, asset);
      if (route.request().method() !== "GET" || url.origin !== PR_ORIGIN || !path.startsWith(`${resolve(dist)}${sep}`)) {
        this.failures.push(`Unexpected HTTP request: ${url.href}`);
        await route.abort();
        return;
      }
      try {
        await route.fulfill({ body: await readFile(path), contentType: contentTypes.get(extname(path)) ?? "application/octet-stream" });
      } catch (error) {
        this.failures.push(`Static asset failed: ${url.href}: ${String(error)}`);
        await route.abort();
      }
    });
    await page.routeWebSocket("**/*", socket => {
      if (socket.url() !== `${PR_ORIGIN.replace("https:", "wss:")}${SIDECAR_WEBSOCKET_PATH}`) {
        this.failures.push(`Unexpected WebSocket: ${socket.url()}`);
        void socket.close().catch(error => this.failures.push(String(error)));
        return;
      }
      this.sockets.add(socket);
      socket.onClose(() => this.sockets.delete(socket));
      socket.onMessage(raw => {
        try {
          const request = parseClientMessage(JSON.parse(String(raw)));
          this.requests.push(request);
          this.answer(socket, request);
        } catch (error) {
          this.failures.push(String(error));
          throw error;
        }
      });
    });
  }

  private send(socket: WebSocketRoute, reply: ServerMessage): void { socket.send(encodeReply(reply)); }
  private broadcast(reply: ServerMessage): void { for (const socket of this.sockets) this.send(socket, reply); }

  stageWrite(): void {
    this.entries = [{ stagedRelativePath: `_inbox/${documentPath}`, promotesTo: documentPath,
      title: "PR document", op: "create", source: "MCP", stagedAt: fixtureTime,
      updatesPath: null, baseSha256: null, proposedTopics: [], proposedStatus: null,
      clearProposedStatus: false, modifiedAt: fixtureTime, bytes: Buffer.byteLength(documentBody),
      contentSha256: createHash("sha256").update(documentBody).digest("hex"), diff: null, stagedBody: documentBody, stagedBodyTruncated: false }];
  }

  private answer(socket: WebSocketRoute, request: ClientMessage): void {
    const send = (reply: ServerMessage): void => this.send(socket, reply);
    const replies = new Map([
      replyEntry("hello", request => {
        send({ type: "hello.ack", requestId: request.requestId, protocolVersion: PROTOCOL_VERSION_MAX,
          protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
          ownerId: "pr-owner", nodeId, capabilities: [] });
      }),
      replyEntry("operator.ask.request", request => {
        if (request.operation.action !== "list") throw new Error(`Unexpected ask action: ${request.operation.action}`);
        send({ type: "operator.ask.result", requestId: request.requestId, result: { kind: "list", asks: [], openCount: 0, nextOffset: null } });
      }),
      replyEntry("agent.feed.subscribe", () => {
        send({ type: "agent.feed.status", nodeId, status: "feed-available",
          actionCapabilities: ["workspace.create", "agent.start", "pane.occupancy", "pane.readiness",
            "pane.close", "directory.list", "directory.resolve", "pane.input", "agent.prompt",
            "pane.keys", "pane.read", "pane.resize", "transcript.read", "corpus.inbox", "corpus.promote"],
          agentCliPresence: { claude: "present" }, launchRoutes: { claude: { route: "none" } },
          launchEnvironment: { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 0 } });
        for (const lane of this.lanes) send(lane);
      }),
      replyEntry("agent.roles.request", request => {
        if (request.operation.action !== "list") throw new Error(`Unexpected role change: ${request.operation.action}`);
        send({ type: "agent.roles.snapshot", requestId: request.requestId, entries: [] });
      }),
      replyEntry("directory.list", request => {
        send({ type: "directory.listing", requestId: request.requestId, nodeId, relativePath: request.relativePath,
          directories: [], truncated: false, absolutePath: "/workspace" });
      }),
      replyEntry("directory.resolve", request => {
        send({ type: "directory.resolved", requestId: request.requestId, nodeId, relativePath: ".", absolutePath: "/workspace" });
      }),
      replyEntry("agent.spawn.managed", request => {
        const { startId, confirmation } = request.placement;
        const route = { label: "Own login", revision: "a".repeat(64) };
        const offer = { nodeId, startId, kind: request.kind, route };
        if (confirmation?.nodeId !== nodeId || confirmation.startId !== startId
          || confirmation.kind !== request.kind || confirmation.route.revision !== route.revision) {
          send({ type: "agent.spawn.placement", requestId: request.requestId, status: "confirm", offer });
          return;
        }
        const identity = String(this.nextLane++);
        const lane: LiveLane = { type: "agent.state", nodeId, agentId: `lane-${identity}`,
          name: request.name, agentName: request.name, sessionId: `session-${identity}`, paneId: `pane-${identity}`,
          occurrenceId: `occurrence-${identity}`, parentAgentId: null, agentKind: "claude", state: "waiting",
          questionId: null, cwd: "/workspace" };
        this.lanes.push(lane);
        send({ type: "agent.spawned", requestId: request.requestId, nodeId, startedState: "interactive_ready",
          agentId: lane.agentId, name: lane.name, sessionId: lane.sessionId, paneId: lane.paneId,
          occurrenceId: lane.occurrenceId, parentAgentId: null, agentKind: "claude" });
        this.broadcast(lane);
      }),
      replyEntry("lease.claim", request => {
        send({ type: "lease.granted", requestId: request.requestId, nodeId, ownerId: "pr-owner", epoch: 1,
          expiresAt: "2099-01-01T00:00:00.000Z", ...("sessionId" in request ? { sessionId: request.sessionId } : { occurrenceId: request.occurrenceId }) });
      }, true),
      replyEntry("lease.release", () => {}),
      replyEntry("session.prompt", request => {
        this.prompted.add(request.sessionId);
        send({ type: "prompt.accepted", requestId: request.requestId, nodeId, epoch: request.epoch,
          sessionId: request.sessionId, startedBy: "text" });
      }, true),
      replyEntry("transcript.read", request => {
        send({ type: "transcript.page", requestId: request.requestId, nodeId, sessionId: request.sessionId,
          items: this.prompted.has(request.sessionId) ? [{ kind: "agent", itemId: "reply-1", revision: 1, recordedAt: fixtureTime,
            text: "PR prompted reply", clip: { clipped: false }, abandoned: false }] : [],
          cursor: "pr-cursor", reachedEnd: true });
      }, true),
      replyEntry("pane.attach", request => {
        if (!("paneId" in request)) return;
        send({ type: "pane.attached", requestId: request.requestId, paneId: request.paneId, epoch: 1, sequence: 0,
          ...("sessionId" in request ? { sessionId: request.sessionId } : { occurrenceId: request.occurrenceId }) });
        send({ type: "pane.snapshot", requestId: request.requestId, paneId: request.paneId, epoch: 1, sequence: 0,
          full: true, truncated: false, geometry: { width: 80, height: 24 }, epochReason: "resubscribe",
          data: Buffer.from(`PR terminal output ${request.paneId}\r\n`).toString("base64") });
      }, true),
      replyEntry("pane.resize", request => {
        if (!("paneId" in request)) return;
        send({ type: "pane.resized", requestId: request.requestId, nodeId, paneId: request.paneId,
          geometry: request.geometry, outcome: "applied" });
      }, true),
      replyEntry("pane.detach", () => {}),
      replyEntry("corpus.cancel", () => {}),
      replyEntry("agent.feed.unsubscribe", () => {}),
      replyEntry("agent.kill", (request, liveLane) => {
        const lane = liveLane!;
        send({ type: "agent.kill.ack", requestId: request.requestId, nodeId, agentId: lane.agentId,
          occurrenceId: lane.occurrenceId, sessionId: lane.sessionId, paneId: lane.paneId, daemonResult: "accepted" });
        this.lanes.splice(this.lanes.indexOf(lane), 1);
        this.prompted.delete(lane.sessionId);
        this.broadcast({ type: "agent.gone", nodeId, agentId: lane.agentId, sessionId: lane.sessionId,
          paneId: lane.paneId, occurrenceId: lane.occurrenceId, reason: "pane-closed" });
        send({ type: "agent.kill.report", requestId: request.requestId, nodeId, agentId: lane.agentId, occurrenceId: lane.occurrenceId,
          sessionId: lane.sessionId, paneId: lane.paneId, revision: 1, departure: "pane-closed-seen",
          verdict: "none-running", fullyRemoved: true, agentProcess: "gone", agentIdentified: true,
          coverage: "complete", unobservedCount: 0, survivors: [], zombies: [] });
      }, true),
      replyEntry("terminal.list.subscribe", request => {
        send({ type: "terminal.list", requestId: request.requestId, terminals: [] });
      }),
      replyEntry("machine.update.subscribe", request => {
        send({ type: "machine.update.list", requestId: request.requestId, runs: [] });
      }),
      replyEntry("corpus.inbox", request => {
        send({ type: "corpus.inbox.listing", requestId: request.requestId, entries: this.entries });
      }),
      replyEntry("corpus.promote", request => {
        if (!this.entries.some(entry => entry.stagedRelativePath === request.stagedRelativePath)) throw new Error("No staged document");
        this.entries = [];
        this.promoted = true;
        send({ type: "corpus.promoted", requestId: request.requestId, stagedRelativePath: request.stagedRelativePath,
          promotesTo: documentPath, stagedCleanupFailed: false, lockReleaseFailed: false });
      }),
      replyEntry("corpus.prefixes", request => {
        send({ type: "corpus.prefixListing", requestId: request.requestId, prefix: request.prefix ?? "", nextCursor: null,
          directDocumentCount: this.promoted ? 1 : 0, prefixes: [], truncated: false, countsComplete: true, source: "host-folder", readAt: new Date().toISOString() });
      }),
      replyEntry("corpus.publication", request => {
        send({ type: "corpus.publication.state", requestId: request.requestId, canonicalNodeId: nodeId, evidence: { kind: "sample",
          sampleId: 1, sampleAgeMilliseconds: 0, result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 } } });
      }),
      replyEntry("corpus.status", request => {
        send({ type: "corpus.state", requestId: request.requestId, source: "host-folder", readAt: new Date().toISOString() });
      }),
      replyEntry("corpus.list", request => {
        send({ type: "corpus.listing", requestId: request.requestId, prefix: request.prefix ?? "", nextCursor: null,
          documents: this.promoted ? [{ relativePath: documentPath, title: "PR document", kind: "Guide",
            modifiedAt: fixtureTime }] : [], truncated: false, source: "host-folder", readAt: new Date().toISOString() });
      }),
      replyEntry("corpus.read", request => {
        if (!this.promoted || request.relativePath !== documentPath) throw new Error(`Document not found: ${request.relativePath}`);
        send({ type: "corpus.document", requestId: request.requestId, relativePath: request.relativePath,
          content: documentBody, source: "host-folder", readAt: new Date().toISOString() });
      }),
    ]);
    const entry = replies.get(request.type);
    if (entry === undefined) throw new Error(`Unexpected client frame: ${request.type}`);
    const lane = entry.requiresLane ? this.lanes.find(candidate => candidate.nodeId === ("nodeId" in request ? request.nodeId : undefined)
      && (!("sessionId" in request) || candidate.sessionId === request.sessionId)
      && (!("paneId" in request) || candidate.paneId === request.paneId)
      && (!("occurrenceId" in request) || candidate.occurrenceId === request.occurrenceId)
      && (!("agentId" in request) || candidate.agentId === request.agentId)) : undefined;
    if (entry.requiresLane && !lane) {
      send({ type: "error", requestId: request.requestId, code: "target-not-found", message: "Lane not found" });
      return;
    }
    entry.reply(request, lane);
  }
}
