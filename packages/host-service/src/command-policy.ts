import { AsyncLocalStorage } from "node:async_hooks";

export type ToolRun = Readonly<{ exitCode: number; stdout: string; stderr: string }>;
export type ToolRunner = (executable: string, argumentList: readonly string[]) => Promise<ToolRun>;
export type ServiceToolRunner = (executable: string, argumentList: readonly string[], signal?: AbortSignal, input?: string) => Promise<ToolRun>;

export type ServiceCommandPolicy = Readonly<{
  environment?: NodeJS.ProcessEnv;
  capture: (program: string, argumentsList: readonly string[], environment?: NodeJS.ProcessEnv, input?: string) => Promise<ToolRun>;
  session: <Value>(argumentsList: readonly string[], work: (signal: AbortSignal) => Promise<Value>) => Promise<Value>;
}>;
const policies = new AsyncLocalStorage<ServiceCommandPolicy | undefined>();
const identities = new AsyncLocalStorage<{ argumentsList: readonly string[]; describe?: (result: ToolRun) => string }>();

export function withServiceCommandPolicy<Value>(policy: ServiceCommandPolicy | undefined, work: () => Promise<Value>): Promise<Value> {
  return policies.run(policy, work);
}

export function serviceCommandPolicy(): ServiceCommandPolicy | undefined { return policies.getStore(); }

export function withServiceCommandIdentity<Value>(argumentsList: readonly string[], work: () => Promise<Value>, describe?: (result: ToolRun) => string): Promise<Value> {
  return identities.run({ argumentsList, ...(describe === undefined ? {} : { describe }) }, work);
}

export function serviceCommandIdentity(): readonly string[] { return identities.getStore()?.argumentsList ?? []; }

export function serviceCommandReading(result: ToolRun): ToolRun {
  return { ...result, stderr: identities.getStore()?.describe?.(result) ?? result.stderr };
}
