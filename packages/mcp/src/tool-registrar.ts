/*
 * Every Cairn tool that is not a corpus tool is registered here, with the roles it is for. This only
 * decides what a session lists; the host still checks each call.
 */
import {CORPUS_INTERNAL_READ_TOOL_NAMES, CORPUS_READER_MCP_CLIENT_NAME, isAgentToolListed, type AgentRole, type CairnToolName} from "@cairn/contract";
import type {McpServer, RegisteredTool, ToolCallback} from "@modelcontextprotocol/sdk/server/mcp.js";
import type {AnySchema} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type {ToolAnnotations} from "@modelcontextprotocol/sdk/types.js";

interface ToolConfig<InputArgs> {
	/** Who the tool is for. Lanes list only their tools. Other named roles also respect hideFromOtherRoles. */
	readonly roles: readonly [AgentRole, ...AgentRole[]];
	/** Limit visibility for every defined, nonempty role. The host checks authorization on each call. */
	readonly hideFromOtherRoles?: boolean;
	readonly title: string;
	/** Without the roles: the registrar puts them in front. */
	readonly description: string;
	readonly inputSchema?: InputArgs;
	readonly annotations?: ToolAnnotations;
}

export interface ToolRegistrar {
	registerTool<InputArgs extends AnySchema | undefined = undefined>(name: CairnToolName, config: ToolConfig<InputArgs>, callback: ToolCallback<InputArgs>): void;
	/** The role, the registered names and the names the role hides, for the start line in the log. */
	describe(): string;
}

const ALLOWED_ONLY_TOOL = "index_status";
const ONLY_TOOL_PREFIX = "--only-tool=";

/** Parses `--only-tool=index_status` from CLI args so env -i launches keep the tool lock. */
export function parseOnlyToolArg(argv: readonly string[]): string | undefined {
	let selected: string | undefined;
	for (const arg of argv) {
		if (arg === "--only-tool" || arg.startsWith(ONLY_TOOL_PREFIX)) {
			const value = arg.startsWith(ONLY_TOOL_PREFIX) ? arg.slice(ONLY_TOOL_PREFIX.length) : "";
			if (value !== ALLOWED_ONLY_TOOL) throw new Error(`Unsupported --only-tool value: ${JSON.stringify(value)}`);
			selected = value;
		}
	}
	return selected;
}

const IGNORED_TOOL = {
	enabled: false,
	enable() {},
	disable() {},
	update() {},
	remove() {},
} as unknown as RegisteredTool;

/** Create it before any tool is registered, so that describe() also names the corpus tools. */
export function createToolRegistrar(server: McpServer, environment: NodeJS.ProcessEnv, onlyTool?: string): ToolRegistrar {
	const role = environment.CAIRN_AGENT_KIND;
	// The child that publishes serves the connector, not an agent.
	const publishes = environment.CAIRN_PUBLISHER_LIFETIME_FD !== undefined;
	const registered: string[] = [];
	const hidden: string[] = [];
	const cairnTools: RegisteredTool[] = [];

	const register: McpServer["registerTool"] = server.registerTool.bind(server);
	server.registerTool = (name, config, callback) => {
		if (onlyTool !== undefined && name !== onlyTool) {
			if (!(CORPUS_INTERNAL_READ_TOOL_NAMES as readonly string[]).includes(name)) hidden.push(name);
			return IGNORED_TOOL;
		}
		if (!(CORPUS_INTERNAL_READ_TOOL_NAMES as readonly string[]).includes(name)) registered.push(name);
		return register(name, config, callback);
	};
	server.server.oninitialized = () => {
		if (server.server.getClientVersion()?.name !== CORPUS_READER_MCP_CLIENT_NAME) return;
		// Set directly, because disable() would also send the reader a notification.
		for (const tool of cairnTools) tool.enabled = false;
	};

	return {
		registerTool(name, {roles, hideFromOtherRoles, description, ...config}, callback) {
			if (publishes) return;
			if (onlyTool !== undefined && name !== onlyTool) {
				hidden.push(name);
				return;
			}
			if (!isAgentToolListed(roles, hideFromOtherRoles, role)) {
				hidden.push(name);
				return;
			}
			cairnTools.push(server.registerTool(name, {...config, description: `[${roles.join(", ")}] ${description}`}, callback));
		},
		describe: () => `Role: ${role === undefined || role === "" ? "none" : JSON.stringify(role)}. Tools: ${registered.join(", ")}. Hidden: ${hidden.join(", ") || "none"}.`,
	};
}
