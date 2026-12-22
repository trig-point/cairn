import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";
import {
  acquireRosterKernelLock,
  unlockRosterKernelLock,
} from "./dispatch-roster-kernel-lock.ts";

export { DispatchRosterLockedError } from "./dispatch-roster-kernel-lock.ts";

export type WritableDispatchRosterEntry = Readonly<{
  parentName: string;
  ticket?: string;
  pane?: string;
  parentLabel?: string;
  /** The machine the parent runs on. Absent means the entry predates cross-machine grouping. */
  parentNode?: string;
  /** The agent's own Cairn agent ID (CAI-2035). */
  cairnAgentId?: string;
  /** The parent's Cairn agent ID, which the feed resolves before the parent's name. */
  parentAgentId?: string;
}>;

export type WritableDispatchRoster = Readonly<{
  version: 2;
  agents: Readonly<Record<string, WritableDispatchRosterEntry>>;
}>;

export type DispatchRosterMutationOptions = Readonly<{
  rosterPath: string;
  onDiagnostic?: (message: string) => void;
  afterRead?: () => Promise<void>;
  isAgentLive?: (agentName: string, pane: string) => Promise<boolean>;
}>;

type MutableDispatchRoster = {
  version: 2;
  agents: Record<string, WritableDispatchRosterEntry>;
};

export async function readWritableDispatchRoster(
  rosterPath: string,
  onDiagnostic?: (message: string) => void,
): Promise<WritableDispatchRoster> {
  void onDiagnostic;
  return await readRosterForMutation(rosterPath);
}

export async function setDispatchRosterParent(
  options: DispatchRosterMutationOptions,
  entry: Readonly<{
    agentName: string;
    parentName: string;
    ticket?: string;
    parentNode?: string;
    pane?: string;
    parentLabel?: string;
    cairnAgentId?: string;
    parentAgentId?: string;
  }>,
): Promise<void> {
  await mutateDispatchRoster(options, async (roster) => {
    const current = roster.agents[entry.agentName];
    if (current?.pane !== undefined
      && entry.pane !== undefined
      && current.pane !== entry.pane) {
      const isLive = options.isAgentLive === undefined
        ? true
        : await options.isAgentLive(entry.agentName, current.pane);
      if (isLive) {
        const message = `dispatch roster update for ${entry.agentName} refused: existing pane ${current.pane} is still live`;
        options.onDiagnostic?.(message);
        throw new Error(message);
      }
    }
    // A regroup of the same known pane is the same agent, so it keeps the ID lane-start minted for
    // it; two rows with no pane say nothing about whether they are one agent.
    const samePane = current?.pane !== undefined && entry.pane !== undefined && current.pane === entry.pane;
    const cairnAgentId = entry.cairnAgentId ?? (samePane ? current.cairnAgentId : undefined);
    const ticket = entry.ticket ?? (samePane ? current.ticket : undefined);
    roster.agents[entry.agentName] = {
      parentName: entry.parentName,
      ...(ticket === undefined ? {} : { ticket }),
      ...(entry.parentNode === undefined ? {} : { parentNode: entry.parentNode }),
      ...(entry.pane === undefined ? {} : { pane: entry.pane }),
      ...(entry.parentLabel === undefined ? {} : { parentLabel: entry.parentLabel }),
      ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
      ...(entry.parentAgentId === undefined ? {} : { parentAgentId: entry.parentAgentId }),
    };
  });
}

export async function clearDispatchRosterParent(
  options: DispatchRosterMutationOptions,
  entry: Readonly<{ agentName: string; pane?: string }>,
): Promise<void> {
  await mutateDispatchRoster(options, (roster) => {
    const current = roster.agents[entry.agentName];
    if (current === undefined) {
      return;
    }
    if (entry.pane !== undefined && current.pane !== undefined && current.pane !== entry.pane) {
      return;
    }
    delete roster.agents[entry.agentName];
  });
}

export async function restoreDispatchRosterParent(
  options: DispatchRosterMutationOptions,
  entry: Readonly<{ agentName: string; pane: string; cairnAgentId?: string; recordedCairnAgentId?: string }>,
): Promise<boolean> {
  let kept = false;
  await mutateDispatchRoster(options, (roster) => {
    const current = roster.agents[entry.agentName];
    if (current === undefined) return;
    // A namesake's entry is another agent's, judged by the ID the identity store recorded, never one minted for this start.
    if (current.cairnAgentId !== undefined && entry.recordedCairnAgentId !== undefined && current.cairnAgentId !== entry.recordedCairnAgentId) return;
    // Deploy restore can give the same lane a new pane ID.
    roster.agents[entry.agentName] = {
      ...current,
      pane: entry.pane,
      ...(entry.cairnAgentId === undefined ? {} : { cairnAgentId: entry.cairnAgentId }),
    };
    kept = true;
  });
  return kept;
}

/** Removes an entry by name and pane, or an unnamed entry by its unique pane. */
export async function forgetDispatchRosterAgent(
  options: DispatchRosterMutationOptions,
  entry: Readonly<{ agentName?: string; pane: string }>,
): Promise<boolean> {
  let removed = false;
  await mutateDispatchRoster(options, (roster) => {
    if (entry.agentName !== undefined) {
      const current = roster.agents[entry.agentName];
      if (current === undefined || (current.pane !== undefined && current.pane !== entry.pane)) {
        return;
      }
      delete roster.agents[entry.agentName];
      removed = true;
      return;
    }

    const matchingNames = Object.entries(roster.agents)
      .filter(([, rosterEntry]) => rosterEntry.pane === entry.pane)
      .map(([rosterName]) => rosterName);
    if (matchingNames.length !== 1) {
      return;
    }
    const matchingName = matchingNames[0];
    if (matchingName === undefined) {
      return;
    }
    delete roster.agents[matchingName];
    removed = true;
  });
  return removed;
}

export async function mutateDispatchRoster(
  options: DispatchRosterMutationOptions,
  mutation: (roster: MutableDispatchRoster) => void | Promise<void>,
): Promise<void> {
  await mkdir(dirname(options.rosterPath), { recursive: true });
  const lock = await acquireRosterKernelLock(dispatchRosterLockPath(options.rosterPath));
  let temporaryPath: string | undefined;
  try {
    const roster = await readRosterForMutation(options.rosterPath);
    await options.afterRead?.();
    const mutableRoster: MutableDispatchRoster = {
      version: 2,
      agents: Object.assign(
        Object.create(null) as Record<string, WritableDispatchRosterEntry>,
        roster.agents,
      ),
    };
    await mutation(mutableRoster);
    await mkdir(dirname(options.rosterPath), { recursive: true });
    temporaryPath = `${options.rosterPath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(
      temporaryPath,
      `${JSON.stringify(mutableRoster, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporaryPath, options.rosterPath);
    temporaryPath = undefined;
  } finally {
    try {
      if (temporaryPath !== undefined) {
        const pathToRemove = temporaryPath;
        await ignoreMissing(() => unlink(pathToRemove));
      }
    } finally {
      await lock.release();
    }
  }
}

export async function unlockDispatchRoster(
  rosterPath: string,
): Promise<void> {
  await mkdir(dirname(rosterPath), { recursive: true });
  await unlockRosterKernelLock(dispatchRosterLockPath(rosterPath));
}

export function dispatchRosterLockPath(rosterPath: string): string {
  return `${rosterPath}.lock`;
}

async function readRosterForMutation(
  rosterPath: string,
): Promise<WritableDispatchRoster> {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(await readFile(rosterPath, "utf8"));
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) {
      return { version: 2, agents: {} };
    }
    throw error;
  }
  if (!isRecord(parsedValue) || parsedValue.version !== 2 || !isRecord(parsedValue.agents)) {
    throw new Error("dispatch roster must contain version 2 and an agents object");
  }
  return { version: 2, agents: parseVersionTwoEntries(parsedValue.agents) };
}

function parseVersionTwoEntries(
  entries: Record<string, unknown>,
): Record<string, WritableDispatchRosterEntry> {
  const agents = Object.create(null) as Record<string, WritableDispatchRosterEntry>;
  for (const [agentName, entryValue] of Object.entries(entries)) {
    if (!isRecord(entryValue)
      || typeof entryValue.parentName !== "string"
      || entryValue.parentName.trim().length === 0
      || !validOptionalText(entryValue.ticket)
      || !validOptionalText(entryValue.pane)
      || !validOptionalText(entryValue.parentLabel)
      || !validOptionalText(entryValue.parentNode)
      || !validOptionalCairnAgentId(entryValue.cairnAgentId)
      || !validOptionalCairnAgentId(entryValue.parentAgentId)) {
      throw new Error(`dispatch roster version 2 entry "${agentName}" is invalid`);
    }
    agents[agentName] = {
      parentName: entryValue.parentName,
      ...(entryValue.ticket === undefined ? {} : { ticket: entryValue.ticket }),
      // Carried through every read, modify, write cycle: an unrelated agent's update must not
      // quietly strip the machine another entry's parent lives on.
      ...(entryValue.parentNode === undefined ? {} : { parentNode: entryValue.parentNode }),
      ...(entryValue.pane === undefined ? {} : { pane: entryValue.pane }),
      ...(entryValue.parentLabel === undefined ? {} : { parentLabel: entryValue.parentLabel }),
      ...(entryValue.cairnAgentId === undefined ? {} : { cairnAgentId: entryValue.cairnAgentId }),
      ...(entryValue.parentAgentId === undefined ? {} : { parentAgentId: entryValue.parentAgentId }),
    };
  }
  return agents;
}

function validOptionalCairnAgentId(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && CAIRN_AGENT_ID_PATTERN.test(value);
}

function validOptionalText(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string" && value.trim().length > 0;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function ignoreMissing(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error: unknown) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}
