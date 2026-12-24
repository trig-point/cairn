import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseAgentParentLink, stableAgentRef, type AgentParentLink, type RawAgentSnapshot, type RawFeedEvent } from "@cairn/contract/fleet";
import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";
import { readRosterFileIdentity, matchesRosterFileIdentity } from "./dispatch-roster.ts";

// The mark is an extra field on a null parent: older builds refuse the whole file for a parent they do not know.
type Entry = Readonly<{ parent: AgentParentLink | null; revision: number; settledByStart?: true }>;
type Entries = Record<string, Entry>;
export type ParentLinkHolder = Readonly<{ agentKind: string; sessionId: string; cairnAgentId?: string }>;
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
    return this.identityKeys({ nodeId: this.options.nodeId, agentKind: snapshot.agent,
      sessionId: snapshot.agent_session?.value, cairnAgentId: snapshot.cairn_agent_id,
      cairnAgentIdStatus: snapshot.cairn_agent_id_status });
  }

  private identityKeys(candidate: Parameters<typeof stableAgentRef>[0]): string[] {
    return [stableAgentRef(candidate), stableAgentRef({ ...candidate, cairnAgentIdStatus: undefined })]
      .flatMap((ref) => ref === undefined ? [] : [JSON.stringify([ref.kind, ref.value])]);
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
      if ("settledByStart" in value && value.settledByStart !== true) throw new Error("Invalid parent assignment resume mark");
      entries[key] = { parent: parseAgentParentLink(value.parent), revision: value.revision,
        ...("settledByStart" in value ? { settledByStart: true as const } : {}) };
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
        // Alias revisions keep a session-only write newer than an older bound identity.
        const entry = this.keys(snapshot).map((key) => entries[key]).filter((candidate) => candidate !== undefined)
          .sort((first, second) => second.revision - first.revision)[0];
        if (entry === undefined || entry.settledByStart === true) return snapshot;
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
    await this.write(keys, { parent: selection }, assertRunnable);
  }

  /**
   * What a resume's start settled outranks every earlier assignment under these keys. Nothing is deleted:
   * an older entry under an agent's other key would count again, and another agent can share one of these keys.
   */
  public async settleAtStart(holder: ParentLinkHolder): Promise<void> {
    const keys = this.identityKeys({ ...holder, nodeId: this.options.nodeId, cairnAgentIdStatus: "bound" });
    if (Object.keys(this.read()).length === 0) return;
    await this.write(keys, { parent: null, settledByStart: true }, () => undefined);
  }

  private async write(keys: readonly string[], change: Omit<Entry, "revision">, assertRunnable: (committing?: boolean) => void | Promise<void>): Promise<void> {
    await mkdir(dirname(this.options.path), { recursive: true }).catch(writeFailed);
    const lock = await acquireRosterKernelLock(`${this.options.path}.lock`).catch(writeFailed);
    const temporary = `${this.options.path}.${process.pid}.${randomUUID()}.tmp`;
    let created = false;
    try {
      let entries: Entries;
      try { entries = this.read(); } catch (error) { writeFailed(error); }
      const revision = Math.max(0, ...Object.values(entries).map((entry) => entry.revision)) + 1;
      if (!Number.isSafeInteger(revision)) writeFailed(new Error("Parent assignment revision exhausted"));
      for (const key of keys) entries[key] = { ...change, revision };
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
