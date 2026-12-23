/*
 * The director's tools. They stay outside registerCorpusTools because they never touch the corpus:
 * each call is one message to the host over the machine's lane socket.
 */
import {randomUUID} from "node:crypto";

import {CORPUS_READER_MCP_CLIENT_NAME, MAX_USAGE_REPLY_BYTES, trackedWorkDirectorRequestSchema, USAGE_REQUEST_DEADLINE_MS, type ServerMessage, type TrackedWorkDirectorRequestMessage, type TrackedWorkDirectorResultMessage} from "@cairn/contract";
import {CONNECT_RETRY_BUDGET_MILLISECONDS, type RetryClock} from "@cairn/contract/connect-retry";
import {decodeUsageSnapshot, PROVIDER_USAGE_VERSION} from "@cairn/contract/fleet";
import {loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PlaneConnectionError, sendAndWait, type PlaneConnection, type PlaneEndpoint} from "@cairn/host-service/plane-client";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

type Operation = TrackedWorkDirectorRequestMessage["operation"];
type Result = TrackedWorkDirectorResultMessage["result"];
type HostCode = Extract<Result, {kind: "error"}>["code"];
type LocalCode = "no-pane-id" | "not-configured" | "refused" | "host-unreachable" | "host-too-old" | "unconfirmed" | "usage-version-mismatch" | "no-answer" | "usage-unreadable" | "invalid-reply";
type OrchestratorState = Extract<Result, {kind: "orchestrator-set"}>["state"];
interface DirectorToolOptions {readonly environment: NodeJS.ProcessEnv; readonly clock?: RetryClock}

/** Every session sees these tools. The host decides who may use them. */
const TOOL_ROLE = "director";
const FOR_WHOM = "Only the director named on the Operator asks page can use this tool.";
/** What the request keeps after a restarting host used up the connect retry's budget. */
const REPLY_MILLISECONDS = 10_000;
const MAX_REPLY_BYTES = 256 * 1024;

const FAILURE: Readonly<Record<HostCode | LocalCode, string>> = {
	"no-pane-id": "This session has no Herdr pane ID, so nothing was sent.",
	"not-configured": "This machine has no working Cairn connection.",
	refused: "The host refused the request.",
	"host-unreachable": "Could not reach the host, so nothing changed.",
	"host-too-old": "Update Cairn on the host to use this tool.",
	unconfirmed: "The host did not confirm, so the change may have been made; the same call is safe to send again.",
	"usage-version-mismatch": "The host and this machine differ on account usage; update the older Cairn.",
	"no-answer": "The host did not answer the usage request.",
	"usage-unreadable": "The host could not read the usage.",
	"invalid-reply": "The host's usage answer could not be read.",
	"pane-not-found": "The host does not see this session's pane.",
	"not-the-director": "This session is not the named director.",
	"no-director-named": "No director is named on the Operator asks page.",
	"not-signed-in-as-lane": "The host no longer accepts this machine's credential.",
	"invalid-project-address": "Give the full Linear address of a project.",
	"workspace-not-connected": "That Linear workspace is not connected to Cairn.",
	"invalid-name": "That is not a valid agent name.",
	"project-not-found": "No tracked project has that item ID.",
	busy: "The host is busy and changed nothing; try again.",
	unavailable: "Tracked work is not available on the host.",
};

const ORCHESTRATOR_STATE: Readonly<Record<OrchestratorState, string>> = {
	running: "an agent with that name is running",
	"not-running": "no agent with that name is running",
	ambiguous: "more than one agent has that name",
	unknown: "Cairn cannot tell whether an agent with that name is running",
};

const line = (text: string) => ({content: [{type: "text" as const, text}]});
const failure = (code: HostCode | LocalCode) => ({...line(`[${code}] ${FAILURE[code]}`), isError: true as const});

function connectFailure(error: unknown): LocalCode {
	const cause = error instanceof PlaneConnectionError ? error.connectCause : undefined;
	const denied = cause !== undefined && "status" in cause && [401, 403].includes(cause.status);
	return denied || (error instanceof Error && error.message.startsWith("plane refused the hello")) ? "refused" : "host-unreachable";
}

function answer(reply: ServerMessage) {
	if (reply.type === "error") {
		if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return failure("host-too-old");
		return failure(reply.code === "internal" ? "unconfirmed" : "refused");
	}
	if (reply.type !== "tracked-work.director.result") return failure("unconfirmed");
	const {result} = reply;
	switch (result.kind) {
		case "added": return line(`Added as item ${result.itemId}; Linear is not read yet.`);
		case "already-tracked": return line(`Already on the board as item ${result.itemId}.`);
		case "orchestrator-set": return line(`Orchestrator set; ${ORCHESTRATOR_STATE[result.state]}.`);
		case "orchestrator-cleared": return line("Orchestrator cleared.");
		case "error": return failure(result.code);
	}
}

type Link = Readonly<{connection: PlaneConnection; signal: AbortSignal}>;

/** The caller closes the connection it gets. A string names why there is none. */
async function connectHost({environment, clock}: DirectorToolOptions, maxReplyBytes: number, replyMilliseconds: number): Promise<Link | LocalCode> {
	const signal = AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS + replyMilliseconds);
	let endpoint: PlaneEndpoint;
	try { endpoint = await loadLanePlaneEndpoint(environment, signal, maxReplyBytes); }
	catch (error) {
		// The message can quote the credential file, so only the kind of error is logged.
		console.error("[cairn-mcp] Cairn connection not loaded:", error instanceof Error ? error.name : typeof error);
		return "not-configured";
	}
	try { return {connection: await openPlaneConnectionWithRetry(endpoint, signal, clock === undefined ? {} : {clock}), signal}; }
	catch (error) { return connectFailure(error); }
}

async function askHost(operation: Operation, options: DirectorToolOptions) {
	const paneId = options.environment.HERDR_PANE_ID?.trim();
	if (paneId === undefined || paneId === "") return failure("no-pane-id");
	const link = await connectHost(options, MAX_REPLY_BYTES, REPLY_MILLISECONDS);
	if (typeof link === "string") return failure(link);
	try {
		return answer(await sendAndWait(link.connection, {type: "tracked-work.director.request", requestId: randomUUID(), paneId, operation}, link.signal));
	} catch (error) {
		console.error("[cairn-mcp] no answer to a tracked work request:", error instanceof Error ? error.name : typeof error);
		return failure("unconfirmed");
	} finally { link.connection.close("terminate"); }
}

function usageAnswer(reply: ServerMessage) {
	if (reply.type === "error") {
		// The router answers an unsupported usage version as an unknown type, whichever side is older.
		if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return failure("usage-version-mismatch");
		return failure(reply.code === "internal" ? "usage-unreadable" : "refused");
	}
	const snapshot = reply.type === "usage.snapshot" ? decodeUsageSnapshot(reply.snapshot) : undefined;
	return snapshot === undefined ? failure("invalid-reply") : line(JSON.stringify(snapshot));
}

async function readUsage(options: DirectorToolOptions) {
	const link = await connectHost(options, MAX_USAGE_REPLY_BYTES, USAGE_REQUEST_DEADLINE_MS);
	if (typeof link === "string") return failure(link);
	try {
		return usageAnswer(await sendAndWait(link.connection, {type: "usage.get", requestId: randomUUID(), version: PROVIDER_USAGE_VERSION}, link.signal));
	} catch (error) {
		console.error("[cairn-mcp] no answer to a usage request:", error instanceof Error ? error.name : typeof error);
		return failure("no-answer");
	} finally { link.connection.close("terminate"); }
}

export function registerDirectorTools(server: McpServer, options: DirectorToolOptions): void {
	// The child that publishes serves the connector, not an agent.
	if (options.environment.CAIRN_PUBLISHER_LIFETIME_FD !== undefined) return;
	const [add, setOrchestrator] = trackedWorkDirectorRequestSchema.shape.operation.options;
	const tools = [
		server.registerTool("tracked_work_add_project", {
			title: "Add a project to the Tracked work board",
			description: `[${TOOL_ROLE}] Adds a Linear project to the Tracked work board. ${FOR_WHOM} ` +
				"url is the project's full Linear address. The answer gives the item ID. Adding a tracked project again changes nothing.",
			inputSchema: add.omit({action: true}),
		}, ({url}) => askHost({action: "add", url}, options)),
		server.registerTool("tracked_work_set_orchestrator", {
			title: "Set a tracked project's orchestrator",
			description: `[${TOOL_ROLE}] Stores which orchestrator leads a project on the Tracked work board. ${FOR_WHOM} ` +
				"itemId is the ID that tracked_work_add_project answers. name is the agent's exact name, or null to clear it.",
			inputSchema: setOrchestrator.omit({action: true}),
		}, ({itemId, name}) => askHost({action: "set-orchestrator", itemId, name}, options)),
		server.registerTool("account_usage_read", {
			title: "Read every account's usage",
			description: `[${TOOL_ROLE}] Returns the host's account usage snapshot as JSON, the same as cairn usage --json: ` +
				"for Claude and Codex, each account's label and its 5-hour and weekly windows, or why a provider was not read.",
			annotations: {readOnlyHint: true},
		}, () => readUsage(options)),
	];
	server.server.oninitialized = () => {
		if (server.server.getClientVersion()?.name !== CORPUS_READER_MCP_CLIENT_NAME) return;
		// Set directly, because disable() would also send the reader a notification.
		for (const tool of tools) tool.enabled = false;
	};
}
