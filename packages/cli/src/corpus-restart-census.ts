import { isAbsolute } from "node:path";
import { requireRestart, restartInteger, restartObject, restartResult, restartStrings, restartText, type RestartResult } from "./corpus-restart-validation.ts";

export type CorpusOwner = Readonly<{
  server_id: string; owner_generation: string; command: string; args: readonly string[]; cwd: string;
  upstream_live: boolean; upstream_pid: number; materialization_state: string; finalization_error: string;
}>;
export type CorpusCensus = Readonly<{ pid: number; daemonGeneration: string; owners: readonly CorpusOwner[] }>;
export type CorpusLaunchTuple = Readonly<{ command: string; args: readonly string[] }>;

function sameLaunch(left: CorpusLaunchTuple, right: CorpusLaunchTuple): boolean {
  return left.command === right.command && left.args.length === right.args.length
    && left.args.every((argument, index) => argument === right.args[index]);
}

function legacyRow(value: unknown): Record<string, unknown> {
  const row = restartObject(value);
  requireRestart(!Object.hasOwn(row, "protocol_era"), "Modern or unknown protocol era");
  requireRestart(restartText(row.server_id) && /^(?:isolated-)?[a-f0-9]{16}(?:-r[1-9][0-9]*)?$/u.test(row.server_id) && restartText(row.command) && restartStrings(row.args), "Invalid owner ID or launch");
  requireRestart(restartText(row.cwd) && isAbsolute(row.cwd), "Invalid owner CWD");
  requireRestart(row.maintenance === undefined || row.maintenance === null, "Owner maintenance is active");
  return row;
}

function statusOwner(value: unknown): CorpusOwner {
  const row = legacyRow(value);
  requireRestart(restartText(row.owner_generation), "Invalid owner generation");
  requireRestart(typeof row.upstream_live === "boolean" && restartInteger(row.upstream_pid), "Invalid upstream evidence");
  requireRestart(typeof row.materialization_state === "string" && ["CACHE_ONLY", "MATERIALIZING", "FINALIZING", "FINALIZE_BLOCKED", "READY"].includes(row.materialization_state), "Invalid materialization state");
  requireRestart(typeof row.finalization_error === "string", "Invalid finalization error");
  return { server_id: row.server_id as string, owner_generation: row.owner_generation, command: row.command as string,
    args: [...row.args as string[]], cwd: row.cwd as string, upstream_live: row.upstream_live, upstream_pid: row.upstream_pid,
    materialization_state: row.materialization_state, finalization_error: row.finalization_error };
}

function uniqueOwners<Owner extends { server_id: string }>(owners: readonly Owner[]): Map<string, Owner> {
  const indexed = new Map(owners.map(owner => [owner.server_id, owner]));
  requireRestart(indexed.size === owners.length, "Duplicate owner ID");
  return indexed;
}

// The list endpoint omits truncation; equal complete ID sets prove coverage.
export function parseCorpusCensus(status: unknown, list: unknown): RestartResult<CorpusCensus> {
  return restartResult("census", () => {
    const raw = restartObject(status);
    requireRestart(raw.daemon === true && raw.engine_name === "mcp-mux" && restartInteger(raw.pid, 1)
      && restartText(raw.daemon_generation), "Invalid daemon identity");
    requireRestart(raw.shutting_down === false && raw.maintenance_error_code === "", "Daemon shutdown or maintenance error");
    requireRestart(Array.isArray(raw.maintenance) && raw.maintenance.length === 0, "Daemon maintenance leases are missing or active");
    requireRestart(restartInteger(raw.owner_count) && Array.isArray(raw.servers)
      && raw.owner_count === raw.servers.length, "Incomplete status census");
    const owners = raw.servers.map(statusOwner);
    const indexed = uniqueOwners(owners);
    if (list === null) requireRestart(owners.length === 0, "Null list with owners");
    else {
      requireRestart(Array.isArray(list) && list.length === owners.length, "Incomplete mux list");
      const listed = list.map(value => {
        const row = legacyRow(value);
        requireRestart(row.engine_name === "mcp-mux", "Wrong list engine");
        return { server_id: row.server_id as string, command: row.command as string, args: row.args as string[] };
      });
      uniqueOwners(listed);
      for (const row of listed) {
        const owner = indexed.get(row.server_id);
        requireRestart(owner !== undefined && sameLaunch(owner, row), "Status and list differ");
      }
    }
    return { pid: raw.pid, daemonGeneration: raw.daemon_generation, owners };
  });
}

export function selectCorpusOwners(census: CorpusCensus, expected: CorpusLaunchTuple): RestartResult<readonly CorpusOwner[]> {
  return restartResult("selection", () => {
    requireRestart(restartText(expected.command) && isAbsolute(expected.command) && restartStrings(expected.args) && expected.args.length === 1
      && restartText(expected.args[0]) && isAbsolute(expected.args[0]), "Invalid expected launch");
    const owners = census.owners.map(statusOwner);
    uniqueOwners(owners);
    requireRestart(owners.every(owner => sameLaunch(owner, expected)), "Unexpected owner launch");
    return owners;
  });
}
