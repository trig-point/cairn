import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveAgentIdentitiesPath } from "@cairn/connector";
import { resolveDispatchRosterPath, type ConfigEnvironment } from "@cairn/contract/config";

type ListedAgent = Readonly<{ name: string; agent: string; cwd: string; agent_session: Readonly<{ source: string; value: string }> }>;

/** The identity store as the connector leaves it for agents it has seen running. */
export async function writeAttachedRecords(rosterPath: string | undefined, environment: ConfigEnvironment, agents: readonly ListedAgent[]): Promise<void> {
  const path = resolveAgentIdentitiesPath(resolveDispatchRosterPath(rosterPath, environment));
  const records = Object.fromEntries(agents.map((agent, index) => [`00000000-0000-4000-8000-00000000000${String(index + 1)}`, {
    herdrSession: "default", agentKind: agent.agent === "agy" ? "gemini" : agent.agent, lastName: agent.name, attached: { cwd: agent.cwd },
    tuple: { agent: agent.agent, source: agent.agent_session.source, kind: "id", value: agent.agent_session.value },
  }]));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, records }), { mode: 0o600 });
}
