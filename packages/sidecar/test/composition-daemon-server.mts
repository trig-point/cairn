import { createServer, type Server, type Socket } from "node:net";
import { withTestDeadline } from "./helpers.mts";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { answerCodexVersionProbe, answerWindowsCodexVersionProbe } from "../../../test-support/codex-version-probe.mts";

/**
 * A stand-in herdr daemon on a unix socket: it answers the calls a composed sidecar makes on its
 * own daemon leg, and records the requests so a test can assert the call landed.
 */
const shellName = process.platform === "win32" ? "cmd.exe" : "zsh";
const answerPaneCodexVersion = process.platform === "win32" ? answerWindowsCodexVersionProbe : answerCodexVersionProbe;

export class CompositionFeedServer {
  private readonly server: Server;
  private agents: Record<string, unknown>[];
  private readonly panes: readonly Record<string, unknown>[];
  private readonly protocol: number;
  private agentStartBusyCount: number;
  private paneText: string;
  private readonly startWorkingOnPrompt: boolean;
  private readonly harnessPid: number;
  private readonly harnessArgv: readonly string[] | undefined;
  private sockets = new Set<Socket>();
  private eventSockets = new Set<Socket>();
  private requests: Array<{ id: string; method: string; params?: Record<string, unknown> }> = [];

  public constructor(
    socketPath: string,
    options: Readonly<{
      respondToAgentList?: boolean;
      agents?: readonly Record<string, unknown>[];
      panes?: readonly Record<string, unknown>[];
      protocol?: number;
      paneText?: string;
      startWorkingOnPrompt?: boolean;
      agentStartBusyCount?: number;
      /** The argv of the harness in every pane; absent answers with a bare shell. */
      harnessArgv?: readonly string[];
      harnessPid?: number;
      startAgent?: (agent: Record<string, unknown>) => Record<string, unknown>;
      replyToStart?: (send: () => void, drop: () => void) => void;
    }> = {},
  ) {
    const respondToAgentList = options.respondToAgentList ?? true;
    this.agents = [...(options.agents ?? [])];
    this.panes = [...(options.panes ?? [])];
    this.protocol = options.protocol ?? 20;
    this.agentStartBusyCount = options.agentStartBusyCount ?? 0;
    this.paneText = options.paneText ?? "composition pane";
    this.startWorkingOnPrompt = options.startWorkingOnPrompt ?? false;
    this.harnessArgv = options.harnessArgv;
    this.harnessPid = options.harnessPid ?? 4242;
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on("error", () => undefined);
      socket.setEncoding("utf8");
      let requestBuffer = "";
      socket.on("data", (chunk: string) => {
        requestBuffer += chunk;
        let newlineIndex = requestBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = requestBuffer.slice(0, newlineIndex).trim();
          requestBuffer = requestBuffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            const request = JSON.parse(line) as {
              id: string;
              method: string;
              params?: Record<string, unknown>;
            };
            this.requests.push(request);
            if (request.method === "events.subscribe") {
              this.eventSockets.add(socket);
            }
            if (request.method !== "agent.list" || respondToAgentList) {
              this.reply(socket, request, options);
            }
          }
          newlineIndex = requestBuffer.indexOf("\n");
        }
      });
      socket.once("close", () => {
        this.sockets.delete(socket);
        this.eventSockets.delete(socket);
      });
    });
    this.server.listen(socketPath);
  }

  private reply(socket: Socket, request: { id: string; method: string; params?: Record<string, unknown> },
    options: { startAgent?: (agent: Record<string, unknown>) => Record<string, unknown>; replyToStart?: (send: () => void, drop: () => void) => void }) {
    if (request.method === "agent.get") {
      const agent = this.agents.find(candidate => candidate.pane_id === request.params?.target
        || candidate.terminal_id === request.params?.target || candidate.name === request.params?.target);
      const reply = agent === undefined
        ? { error: { code: "agent_not_found", message: "No agent in pane" } }
        : { result: { type: "agent_info", agent } };
      socket.write(`${JSON.stringify({ id: request.id, ...reply })}\n`);
    } else if (request.method === "agent.start" && this.agentStartBusyCount > 0) {
      this.agentStartBusyCount -= 1;
      socket.write(`${JSON.stringify({
        id: request.id,
        error: {
          code: "agent_pane_busy",
          message: "agent target pane w2:p1 is not an available shell",
        },
      })}\n`);
    } else {
      const result = this.resultFor(request, options.startAgent);
      const send = () => { if (!socket.destroyed) socket.write(`${JSON.stringify({ id: request.id, result })}\n`); };
      if (request.method === "agent.start" && options.replyToStart !== undefined) options.replyToStart(send, () => socket.destroy());
      else send();
    }
  }

  public async ready(): Promise<void> {
    if (this.server.listening) {
      return;
    }
    await withTestDeadline(
      new Promise<void>((resolve, reject) => {
        this.server.once("listening", resolve);
        this.server.once("error", reject);
      }),
      "composition feed server listen",
    );
  }

  public async waitForConnection(): Promise<void> {
    let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
    try {
      await withTestDeadline(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (this.sockets.size > 0) {
              resolve();
              return;
            }
            scheduledPoll = setImmediate(poll);
          };
          poll();
        }),
        "composition feed connection",
      );
    } finally {
      if (scheduledPoll !== undefined) {
        clearImmediate(scheduledPoll);
      }
    }
  }

  public async waitForRequest(method: string): Promise<void> {
    let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
    try {
      await withTestDeadline(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (this.requests.some((request) => request.method === method)) {
              resolve();
              return;
            }
            scheduledPoll = setImmediate(poll);
          };
          poll();
        }),
        `composition daemon request ${method}`,
      );
    } finally {
      if (scheduledPoll !== undefined) {
        clearImmediate(scheduledPoll);
      }
    }
  }

  public requestsFor(method: string): readonly Readonly<{
    id: string;
    method: string;
    params?: Record<string, unknown>;
  }>[] {
    return this.requests.filter((request) => request.method === method);
  }

  public async waitForDisconnect(): Promise<void> {
    let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
    try {
      await withTestDeadline(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (this.sockets.size === 0) {
              resolve();
              return;
            }
            scheduledPoll = setImmediate(poll);
          };
          poll();
        }),
        "composition feed disconnect",
      );
    } finally {
      if (scheduledPoll !== undefined) {
        clearImmediate(scheduledPoll);
      }
    }
  }

  public emitEvent(event: Readonly<Record<string, unknown>>): void {
    const serializedEvent = `${JSON.stringify(event)}\n`;
    for (const eventSocket of this.eventSockets) {
      eventSocket.write(serializedEvent);
    }
  }

  public setAgents(agents: readonly Record<string, unknown>[]): void {
    this.agents = [...agents];
  }

  public async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) {
          resolve();
          return;
        }
        reject(error);
      });
    });
  }

  private resultFor(request: {
    id: string;
    method: string;
    params?: Record<string, unknown>;
  }, startAgent?: (agent: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
    if (request.method === "agent.list") {
      return { type: "agent_list", agents: this.agents };
    }
    if (request.method === "pane.list") {
      return { type: "pane_list", panes: this.panes };
    }
    if (request.method === "events.subscribe") {
      return { type: "subscription_started" };
    }
    if (request.method === "ping") {
      return { type: "pong", version: "test", protocol: this.protocol, capabilities: {} };
    }
    if (request.method === "pane.read") {
      return { type: "pane_read", read: { text: this.paneText, revision: 0, truncated: false } };
    }
    if (request.method === "workspace.create") {
      return {
        type: "workspace_created",
        workspace: { workspace_id: "spawned-local-workspace" },
        root_pane: {
          pane_id: "spawned-local-pane",
          terminal_id: "spawned-local-terminal",
        },
      };
    }
    if (request.method === "pane.get" && request.params?.pane_id === "spawned-local-pane") {
      return { type: "pane_info", pane: { terminal_id: "spawned-local-terminal" } };
    }
    if (request.method === "pane.send_input" && answerPaneCodexVersion(request.params?.text, MANAGED_CODEX_VERSION)) {
      return { type: "ok" };
    }
    if (request.method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: request.params?.pane_id,
          shell_pid: 4242,
          foreground_process_group_id: this.harnessPid,
          // An unset argv drops out of the JSON reply.
          foreground_processes: [{ pid: this.harnessPid, name: shellName, argv0: shellName, argv: this.harnessArgv }],
        },
      };
    }
    if (request.method === "agent.start") {
      const name = request.params?.name;
      if (typeof name !== "string") {
        throw new Error("composition agent.start requires a name");
      }
      const agent = {
        terminal_id: "spawned-local-terminal",
        agent_status: "working",
        agent: "codex",
        name,
        pane_id: "spawned-local-pane",
        workspace_id: "spawned-local-workspace",
        agent_session: {
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: "spawned-local-session",
        },
      };
      const launched = startAgent?.(agent) ?? agent;
      this.agents.push(launched);
      setImmediate(() => this.emitEvent({
        event: "pane.agent_detected",
        data: {
          pane_id: agent.pane_id,
          workspace_id: agent.workspace_id,
          agent: "codex",
        },
      }));
      return { type: "agent_started", agent: launched };
    }
    if (request.method === "agent.prompt" && this.startWorkingOnPrompt) {
      const agent = this.agents.find(agent => agent.pane_id === request.params?.target);
      if (agent !== undefined) {
        agent.agent_status = "working";
        this.emitEvent({ event: "pane.agent_status_changed",
          data: { pane_id: agent.pane_id, workspace_id: agent.workspace_id, agent_status: agent.agent_status } });
      }
    }
    const deliveredText = request.params?.text;
    if (typeof deliveredText === "string") {
      this.paneText += deliveredText;
    }
    return { type: request.method === "agent.prompt" ? "agent_prompted" : "ok" };
  }
}
