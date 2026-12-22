import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseAgentParentLink, stableAgentRef, type AgentParentLink, type RawAgentSnapshot, type RawFeedEvent } from "@cairn/contract/fleet";
import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";
import { readRosterFileIdentity, matchesRosterFileIdentity, parseDispatchRoster, type DispatchRosterEntries } from "./dispatch-roster.ts";

type Entry = Readonly<{ parent: AgentParentLink | null; revision: number }>;
export type ParentAssignment = Readonly<{ kind: "assigned"; parent: AgentParentLink | null }> | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unreadable"; message: string }>;
/** A restored agent's parent as its two owners say: a Cairn ID, a proven none, or unknown with the reason. */
export type RestoredParent = Readonly<{ kind: "known"; parentAgentId: string }> | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unknown"; reason: string }>;
type Entries = Record<string, Entry>;
type Options = Readonly<{ path: string; nodeId: string; onDiagnostic: (message: string) => void }>;

export class ParentLinksWriteError extends Error {
  public constructor(cause: unknown) { super("Parent assignment write failed", { cause }); this.name = "ParentLinksWriteError"; }
}

function writeFailed(error: unknown): never { throw new ParentLinksWriteError(error); }

/** The parent assignments sit beside the dispatch roster, for the connector and the host sidecar alike. */
export function resolveAgentParentLinksPath(dispatchRosterPath: string): string {
  return join(dirname(dispatchRosterPath), "agent-parent-links.json");
}

export class AgentParentLinks {
  private readonly options: Options;
  private fileIdentity: ReturnType<typeof readRosterFileIdentity> | null | undefined;
  private cached: Entries = Object.create(null) as Entries;
  private cacheError: Error | undefined;
  private reportedFailure: string | undefined;
  public constructor(options: Options) { this.options = options; }

  private keys(snapshot: RawAgentSnapshot): string[] {
    const candidate = { nodeId: this.options.nodeId, agentKind: snapshot.agent,
      sessionId: snapshot.agent_session?.value, cairnAgentId: snapshot.cairn_agent_id,
      cairnAgentIdStatus: snapshot.cairn_agent_id_status };
    return [stableAgentRef(candidate), stableAgentRef({ ...candidate, cairnAgentIdStatus: undefined })]
      .flatMap((ref) => ref === undefined ? [] : [JSON.stringify([ref.kind, ref.value])]);
  }

  // Alias revisions keep a session-only write newer than an older bound identity.
  private newest(entries: Entries, snapshot: RawAgentSnapshot): Entry | undefined {
    return this.keys(snapshot).map((key) => entries[key]).filter((candidate) => candidate !== undefined)
      .sort((first, second) => second.revision - first.revision)[0];
  }

  /** The operator's assignment for one agent by the same keys and revision rule as apply; null assigns no parent. */
  public assignmentFor(snapshot: RawAgentSnapshot): ParentAssignment {
    try {
      const entry = this.newest(this.readCached(), snapshot);
      return entry === undefined ? { kind: "none" } : { kind: "assigned", parent: entry.parent };
    } catch (error) {
      return { kind: "unreadable", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private read(): Entries {
    let contents: string;
    try { contents = readFileSync(this.options.path, "utf8"); }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return Object.create(null) as Entries;
      throw error;
    }
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed !== "object" || parsed === null || !("version" in parsed) || parsed.version !== 2
      || !("agents" in parsed) || typeof parsed.agents !== "object" || parsed.agents === null || Array.isArray(parsed.agents)) {
      throw new Error("Parent assignments unavailable");
    }
    const entries = Object.create(null) as Entries;
    for (const [key, value] of Object.entries(parsed.agents as Record<string, unknown>)) {
      const identity: unknown = JSON.parse(key);
      if (!Array.isArray(identity) || identity.length !== 2 || typeof identity[0] !== "string"
        || typeof identity[1] !== "string" || JSON.stringify(identity) !== key) throw new Error("Invalid parent assignment identity");
      parseAgentParentLink({ ref: { kind: identity[0], node: this.options.nodeId, value: identity[1] }, label: "stored agent" });
      if (typeof value !== "object" || value === null || !("parent" in value) || !("revision" in value)
        || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) throw new Error("Invalid parent assignment revision");
      entries[key] = { parent: parseAgentParentLink(value.parent), revision: value.revision };
    }
    return entries;
  }

  private readCached(): Entries {
    let identity: ReturnType<typeof readRosterFileIdentity> | null;
    try { identity = readRosterFileIdentity(this.options.path); }
    catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
      identity = null;
    }
    if ((identity === null && this.fileIdentity === null)
      || (identity !== null && matchesRosterFileIdentity(identity, this.fileIdentity ?? undefined))) {
      if (this.cacheError !== undefined) throw this.cacheError;
      return this.cached;
    }
    this.fileIdentity = identity;
    try {
      this.cached = this.read(); this.cacheError = undefined; this.reportedFailure = undefined;
      return this.cached;
    } catch (error) { this.cacheError = error instanceof Error ? error : new Error(String(error)); throw this.cacheError; }
  }

  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    try {
      const entries = this.readCached();
      return { ...event, agents: event.agents.map((snapshot) => {
        const entry = this.newest(entries, snapshot);
        if (entry === undefined) return snapshot;
        const parent = entry.parent;
        return { ...snapshot, parent_link: parent, parent_agent_id: parent?.ref.value ?? null,
          parent_label: parent?.label ?? null, parent_name: null, parent_node: null };
      }) };
    } catch (error) {
      const message = `Parent assignments unavailable: ${error instanceof Error ? error.message : String(error)}`;
      if (this.reportedFailure !== message) { this.reportedFailure = message; this.options.onDiagnostic(message); }
      return { ...event, agents: event.agents.map((snapshot) => ({ ...snapshot, parent_links_unavailable: true })) };
    }
  }

  public async set(snapshot: RawAgentSnapshot, parent: AgentParentLink | null, assertRunnable: (committing?: boolean) => void | Promise<void>): Promise<void> {
    const keys = this.keys(snapshot);
    if (keys.length === 0) throw new Error("Agent is starting");
    const selection = parseAgentParentLink(parent);
    await mkdir(dirname(this.options.path), { recursive: true }).catch(writeFailed);
    const lock = await acquireRosterKernelLock(`${this.options.path}.lock`).catch(writeFailed);
    const temporary = `${this.options.path}.${process.pid}.${randomUUID()}.tmp`;
    let created = false;
    try {
      let entries: Entries;
      try { entries = this.read(); } catch (error) { writeFailed(error); }
      const revision = Math.max(0, ...Object.values(entries).map((entry) => entry.revision)) + 1;
      if (!Number.isSafeInteger(revision)) writeFailed(new Error("Parent assignment revision exhausted"));
      for (const key of keys) entries[key] = { parent: selection, revision };
      await assertRunnable();
      created = true;
      await writeFile(temporary, `${JSON.stringify({ version: 2, agents: entries })}\n`, { mode: 0o600 }).catch(writeFailed);
      await assertRunnable(true);
      await rename(temporary, this.options.path).catch(writeFailed);
      created = false;
      this.fileIdentity = undefined;
    } finally {
      try { if (created) await rm(temporary, { force: true }); }
      finally { await lock.release(); }
    }
  }
}

/**
 * CAI-6301: a restore with no sidecar behind it reads its parent from the two owners at that moment. The
 * assignments win; only with none does the roster entry count, and only when it carries this agent's Cairn ID.
 */
export function restoredParent(links: AgentParentLinks, rosterPath: string,
  agent: Readonly<{ name: string; snapshot: RawAgentSnapshot; cairnAgentId: string | undefined }>): RestoredParent {
  const assignment = links.assignmentFor(agent.snapshot);
  if (assignment.kind === "unreadable") return { kind: "unknown", reason: `parent assignments unreadable: ${assignment.message}` };
  if (assignment.kind === "assigned") {
    const { parent } = assignment;
    if (parent === null) return { kind: "none" };
    return parent.ref.kind === "cairn" ? { kind: "known", parentAgentId: parent.ref.value }
      : { kind: "unknown", reason: "its parent is assigned by session, with no Cairn ID" };
  }
  if (agent.cairnAgentId === undefined) return { kind: "unknown", reason: "no recorded Cairn ID to match a roster entry" };
  let entries: DispatchRosterEntries;
  try { entries = parseDispatchRoster(readFileSync(rosterPath, "utf8")); }
  catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return { kind: "none" };
    return { kind: "unknown", reason: `dispatch roster unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
  const entry = entries.get(agent.name);
  if (entry === undefined) return { kind: "none" };
  if (entry.cairnAgentId !== agent.cairnAgentId || entry.parentAgentId === undefined) {
    return { kind: "unknown", reason: "its roster entry is not this agent's or names no parent ID" };
  }
  return { kind: "known", parentAgentId: entry.parentAgentId };
}
