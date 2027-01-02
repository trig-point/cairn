import {AsyncLocalStorage} from "node:async_hooks";
import {roleForAgentName, type AgentRole} from "@cairn/contract";
import type {FleetRoster} from "@cairn/contract/fleet";
import type {CALLER_PANE_REFUSALS, PaneCheck} from "@cairn/host-service/plane-client";

export interface CallerContext {
	readonly paneId?: string; readonly role?: string; readonly targetPid?: number;
	readonly processStartTime?: string; readonly environment: NodeJS.ProcessEnv; readonly clientName?: string; readonly signal?: AbortSignal;
}
export type ResolvedCallerIdentity =
	| Readonly<{ok: true; paneId: string; role: string | undefined}>
	| Readonly<{ok: false; refusal: keyof typeof CALLER_PANE_REFUSALS; cause?: string; role: string | undefined}>;
export interface CallerIdentityDeps {
	readonly checkPane?: PaneCheck;
	readonly lookupPaneRole?: (paneId: string, signal?: AbortSignal) => Promise<AgentRole | undefined>;
	readonly lookupPidPane?: (targetPid: number, signal?: AbortSignal) => Promise<Readonly<{paneId: string; role?: AgentRole}> | undefined>;
}
const callerStore = new AsyncLocalStorage<CallerContext>(), signalStore = new AsyncLocalStorage<AbortSignal | undefined>();
export const runWithCallerContext = <Result>(context: CallerContext, work: () => Result): Result => callerStore.run(context, work);
export const runWithRequestSignal = <Result>(signal: AbortSignal | undefined, work: () => Result): Result => signalStore.run(signal, work);
export function currentCallerContext(): CallerContext | undefined;
export function currentCallerContext(fallback: CallerContext): CallerContext;
export function currentCallerContext(fallback?: CallerContext): CallerContext | undefined { return callerStore.getStore() ?? fallback; }
export const currentRequestSignal = (): AbortSignal | undefined => combineSignals(callerStore.getStore()?.signal, signalStore.getStore());
export const combineSignals = (first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined =>
	first === undefined ? second : second === undefined || first === second ? first : AbortSignal.any([first, second]);
export const mergeCallerSignal = (caller: CallerContext, signal?: AbortSignal): CallerContext => {
	const merged = combineSignals(caller.signal, signal);
	return merged === caller.signal ? caller : {...caller, ...(merged && {signal: merged})};
};
export function callerContextFromEnvironment(environment: NodeJS.ProcessEnv, clientName?: string): CallerContext {
	const snapshot: NodeJS.ProcessEnv = {...environment}, paneId = snapshot.HERDR_PANE_ID?.trim(), role = snapshot.CAIRN_AGENT_KIND?.trim();
	return {environment: snapshot, targetPid: process.pid, ...(paneId && {paneId}), ...(role && {role}), ...(clientName && {clientName})};
}
export function callerPaneFromContext(caller: Pick<CallerContext, "paneId" | "environment">): Readonly<{paneId: string}> | Readonly<{refusal: "no-pane-id" | "background-session"}> {
	if (caller.environment.CLAUDE_JOB_DIR?.trim()) return {refusal: "background-session"};
	const paneId = caller.paneId?.trim() || caller.environment.HERDR_PANE_ID?.trim();
	return paneId ? {paneId} : {refusal: "no-pane-id"};
}
export const authoritativeAgentRole = (agent: Readonly<{name: string; role?: AgentRole}>): AgentRole =>
	agent.role ?? (/(?:^|[-_])director$/u.test(agent.name.toLowerCase()) ? "director" : roleForAgentName(agent.name));
export const lookupPaneRoleFromRoster = (roster: FleetRoster, nodeId: string, paneId: string): AgentRole | undefined => {
	const agent = roster.agents.find(candidate => candidate.nodeId === nodeId && candidate.paneId === paneId);
	return agent === undefined ? undefined : authoritativeAgentRole(agent);
};
/** Resolves verified pane and authoritative role without trusting agent-stripped env vars. */
export async function resolveCallerIdentity(caller: CallerContext, deps: CallerIdentityDeps = {}): Promise<ResolvedCallerIdentity> {
	const fallbackRole = caller.role?.trim() || caller.environment.CAIRN_AGENT_KIND?.trim() || undefined;
	if (caller.environment.CLAUDE_JOB_DIR?.trim()) return {ok: false, refusal: "background-session", role: fallbackRole};
	const knownPane = caller.paneId?.trim() || caller.environment.HERDR_PANE_ID?.trim();
	const discovered = knownPane || caller.targetPid === undefined ? undefined : await deps.lookupPidPane?.(caller.targetPid, caller.signal);
	const paneId = knownPane || discovered?.paneId.trim() || undefined;
	if (paneId === undefined) return {ok: false, refusal: "no-pane-id", role: fallbackRole};
	const refused = await deps.checkPane?.(paneId, {...(caller.targetPid !== undefined && {targetPid: caller.targetPid}), ...(caller.processStartTime !== undefined && {processStartTime: caller.processStartTime}), environment: caller.environment, ...(caller.signal && {signal: caller.signal})});
	if (refused !== undefined) return {ok: false, refusal: refused.refusal, ...("cause" in refused ? {cause: refused.cause} : {}), role: fallbackRole};
	return {ok: true, paneId, role: (await deps.lookupPaneRole?.(paneId, caller.signal)) ?? discovered?.role ?? fallbackRole};
}
