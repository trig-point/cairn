/*
 * Every Cairn tool that is not a corpus tool is registered here, with the roles it is for. This only
 * decides what a session lists; the host still checks each call.
 */
import {CORPUS_INTERNAL_READ_TOOL_NAMES, CORPUS_READER_MCP_CLIENT_NAME, isAgentToolListed, type AgentRole, type CairnToolName} from "@cairn/contract";
import type {McpServer, ToolCallback} from "@modelcontextprotocol/sdk/server/mcp.js";
import type {AnySchema, SchemaOutput} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type {RequestHandlerExtra} from "@modelcontextprotocol/sdk/shared/protocol.js";
import {ListToolsRequestSchema, type ServerNotification, type ServerRequest, type ToolAnnotations} from "@modelcontextprotocol/sdk/types.js";
import {callerContextFromEnvironment, currentCallerContext, mergeCallerSignal, runWithCallerContext, runWithRequestSignal, type CallerContext} from "./caller-context.ts";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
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

export type RegistrarToolCallback<InputArgs extends AnySchema | undefined = undefined> = InputArgs extends AnySchema
	? (args: SchemaOutput<InputArgs>, extra: ToolExtra, caller: CallerContext) => ReturnType<ToolCallback<InputArgs>>
	: (extra: ToolExtra, caller: CallerContext) => ReturnType<ToolCallback<undefined>>;
export interface ToolRegistrarOptions { readonly resolveCaller?: (extra?: Readonly<{signal?: AbortSignal}>) => CallerContext | Promise<CallerContext>; }
export interface ToolRegistrar {
	registerTool<InputArgs extends AnySchema | undefined = undefined>(name: CairnToolName, config: ToolConfig<InputArgs>, callback: RegistrarToolCallback<InputArgs>): void;
	/** The role, the registered names and the names the role hides, for the start line in the log. */
	describe(): string;
}

/** Create it before any tool is registered, so that describe() also names the corpus tools. */
export function createToolRegistrar(server: McpServer, environment: NodeJS.ProcessEnv, options: ToolRegistrarOptions = {}): ToolRegistrar {
	const baseEnvironment: NodeJS.ProcessEnv = {...environment}, role = baseEnvironment.CAIRN_AGENT_KIND;
	// The child that publishes serves the connector, not an agent.
	const publishes = baseEnvironment.CAIRN_PUBLISHER_LIFETIME_FD !== undefined;
	const registered: string[] = [], hidden: string[] = [];
	const cairnTools = new Map<string, Readonly<{roles: readonly [AgentRole, ...AgentRole[]]; hideFromOtherRoles?: boolean}>>();
	let initializedClientName: string | undefined;
	const resolveRequestCaller = async (extra?: Readonly<{signal?: AbortSignal}>): Promise<Readonly<{caller: CallerContext; explicit: boolean}>> => {
		const explicit = options.resolveCaller !== undefined ? await options.resolveCaller(extra) : currentCallerContext();
		return {caller: mergeCallerSignal(explicit ?? callerContextFromEnvironment(baseEnvironment, initializedClientName), extra?.signal), explicit: explicit !== undefined};
	};
	const isVisible = (name: string, caller: CallerContext): boolean => {
		const entry = cairnTools.get(name);
		return entry === undefined || (caller.environment.CAIRN_PUBLISHER_LIFETIME_FD === undefined && caller.clientName !== CORPUS_READER_MCP_CLIENT_NAME && isAgentToolListed(entry.roles, entry.hideFromOtherRoles, caller.role));
	};
	const runScoped = <Result>({caller, explicit}: Readonly<{caller: CallerContext; explicit: boolean}>, work: () => Result): Result =>
		explicit ? runWithCallerContext(caller, work) : runWithRequestSignal(caller.signal, work);
	const wrap = (hasSchema: boolean, callback: (...args: unknown[]) => unknown, passCaller: boolean) => hasSchema
		? async (args: unknown, extra: ToolExtra) => { const resolved = await resolveRequestCaller(extra); return await runScoped(resolved, () => passCaller ? callback(args, extra, resolved.caller) : callback(args, extra)); }
		: async (extra: ToolExtra) => { const resolved = await resolveRequestCaller(extra); return await runScoped(resolved, () => passCaller ? callback(extra, resolved.caller) : callback(extra)); };
	// Filter tools/list per request without mutating shared McpServer tool state.
	const setRequestHandler = server.server.setRequestHandler.bind(server.server);
	server.server.setRequestHandler = ((schema: unknown, handler: (request: unknown, extra: ToolExtra) => unknown) => schema !== ListToolsRequestSchema
		? setRequestHandler(schema as Parameters<typeof setRequestHandler>[0], handler as Parameters<typeof setRequestHandler>[1])
		: setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
			const [listed, {caller}] = await Promise.all([Promise.resolve(handler(request, extra)) as Promise<{tools: {name: string}[]}>, resolveRequestCaller(extra)]);
			return {...listed, tools: listed.tools.filter((tool) => isVisible(tool.name, caller))};
		})) as typeof server.server.setRequestHandler;
	const register: McpServer["registerTool"] = server.registerTool.bind(server);
	server.registerTool = ((name: string, config: {inputSchema?: AnySchema}, callback: (...args: unknown[]) => unknown) => {
		if (!(CORPUS_INTERNAL_READ_TOOL_NAMES as readonly string[]).includes(name)) registered.push(name);
		return register(name, config as Parameters<McpServer["registerTool"]>[1], wrap(config.inputSchema !== undefined, callback, false) as Parameters<McpServer["registerTool"]>[2]);
	}) as McpServer["registerTool"];
	const previousInitialized = server.server.oninitialized;
	server.server.oninitialized = () => { previousInitialized?.(); initializedClientName = server.server.getClientVersion()?.name; };
	return {
		registerTool(name, {roles, hideFromOtherRoles, description, ...config}, callback) {
			cairnTools.set(name, {roles, ...(hideFromOtherRoles === undefined ? {} : {hideFromOtherRoles})});
			if (!publishes) (isAgentToolListed(roles, hideFromOtherRoles, role) ? registered : hidden).push(name);
			register(name, {...config, description: `[${roles.join(", ")}] ${description}`} as Parameters<McpServer["registerTool"]>[1],
				wrap(config.inputSchema !== undefined, callback as (...args: unknown[]) => unknown, true) as Parameters<McpServer["registerTool"]>[2]);
		},
		describe: () => `Role: ${role === undefined || role === "" ? "none" : JSON.stringify(role)}. Tools: ${registered.join(", ")}. Hidden: ${hidden.join(", ") || "none"}.`,
	};
}
