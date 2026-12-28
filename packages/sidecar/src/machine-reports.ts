import type { CorpusToolsReport } from "@cairn/contract";
import { readFileSync } from "node:fs";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { compareRoleNumber, recordedRolesOf, reportedOs, type MachineOs, type RecordedRole, type RoleReport } from "@cairn/contract/fleet";

/** What a machine's newest hello said about itself. Without `os`, the machine never reported its system. */
export type MachineReport = Readonly<{ os?: MachineOs | undefined; build: string; connectorProtocol?: number | undefined; updateNeedsPassword?: true | undefined;
  /** Never saved: only a hello since the host started says it. */
  corpusTools?: CorpusToolsReport | undefined }>;
export type MachineReportsOptions = Readonly<{
  path: string;
  /** The generation of the credential a machine is admitted under now; undefined for one that is not admitted. */
  admittedGeneration: (nodeId: string) => number | undefined;
  onDiagnostic: (message: string) => void;
  /** The ID of this server's start; undefined when it could not be saved, and then no machine counts as reported. */
  start?: string | undefined;
}>;

type Row = MachineReport & Readonly<{ nodeId: string; credentialGeneration: number;
  /** The highest number this machine reported for each role, with the machine it last named for it. */
  roles?: readonly RecordedRole[];
  /** The server start in which this machine last reported its roles, even when it knew no number. */
  reportedStart?: string }>;

function rowOf(value: unknown): Row {
  const { nodeId, credentialGeneration, os, build, connectorProtocol, updateNeedsPassword, roles, reportedStart } = value as Record<string, unknown>;
  const known = recordedRolesOf(roles);
  if (typeof nodeId !== "string" || typeof credentialGeneration !== "number" || typeof build !== "string" || (roles !== undefined && known === undefined)
    || (reportedStart !== undefined && typeof reportedStart !== "string")) throw new Error("unknown format");
  return { nodeId, credentialGeneration, ...reportedOs(os), build, ...(typeof connectorProtocol === "number" ? { connectorProtocol } : {}),
    ...(updateNeedsPassword === true ? { updateNeedsPassword } : {}), ...(known === undefined ? {} : { roles: known }), ...(reportedStart === undefined ? {} : { reportedStart }) };
}

/** The higher number for each role, with its machine. The newest report of an equal number names the machine. */
function highestRoles(known: readonly RecordedRole[] = [], reported: readonly RecordedRole[] = []): readonly RecordedRole[] {
  const newer = reported.filter((one) => ["newer", "same-number"].includes(compareRoleNumber(known.find(({ role }) => role === one.role), one)));
  return newer.length === 0 ? known : [...known.filter((one) => !newer.some(({ role }) => role === one.role)), ...newer];
}

/**
 * The operating system, Cairn build and role numbers each admitted machine last reported, refused machines included, in a file of
 * the host so that an offline machine still has them after a restart. No method throws: a failed write is reported,
 * the value stays in memory, and the next report writes it again.
 */
export class MachineReports {
  readonly #options: MachineReportsOptions;
  readonly #rows = new Map<string, Row>();
  #unsaved = false;
  /** The file exists and could not be read or is not valid, so its rows are unknown and nothing may be written over it. */
  #unread = false;
  /** Heartbeats repeat a failed save, so the same failure is said once. */
  #saidFailure: string | undefined;
  #writes: Promise<void> = Promise.resolve();

  public constructor(options: MachineReportsOptions) {
    this.#options = options;
    try {
      this.#load();
    } catch (error: unknown) {
      this.#unread = true;
      options.onDiagnostic(`Machine systems and builds could not be read from ${options.path}; the next save reads it again first: ${String(error)}`);
    }
  }

  /** The same answer for a live, a refused and an offline machine. */
  public read(nodeId: string): MachineReport | undefined {
    const row = this.#admitted(nodeId);
    if (row === undefined) return undefined;
    const { os, build, connectorProtocol, updateNeedsPassword } = row;
    return { ...(os === undefined ? {} : { os }), build, ...(connectorProtocol === undefined ? {} : { connectorProtocol }),
      ...(updateNeedsPassword === undefined ? {} : { updateNeedsPassword }) };
  }

  #admitted(nodeId: string): Row | undefined {
    const row = this.#rows.get(nodeId);
    return row?.credentialGeneration === this.#options.admittedGeneration(nodeId) ? row : undefined;
  }

  /** A report without a system keeps the known one, which cannot change; the build always follows the newest hello. */
  public record(nodeId: string, credentialGeneration: number, report: MachineReport): boolean {
    if (credentialGeneration !== this.#options.admittedGeneration(nodeId)) return false;
    const known = this.#admitted(nodeId);
    const os = report.os ?? known?.os;
    const { build, updateNeedsPassword } = report;
    const connectorProtocol = report.connectorProtocol ?? known?.connectorProtocol;
    const changed = known === undefined || known.os !== os || known.build !== build || known.connectorProtocol !== connectorProtocol
      || known.updateNeedsPassword !== updateNeedsPassword;
    if (!changed && !this.#unsaved) return false;
    // The password note is set even when it is gone, so an earlier one doesn't stay.
    this.#rows.set(nodeId, { ...known, nodeId, credentialGeneration, ...(os === undefined ? {} : { os }), build,
      ...(connectorProtocol === undefined ? {} : { connectorProtocol }), updateNeedsPassword });
    this.#save();
    return changed;
  }

  /**
   * Whether the machine reported a higher number for a role than before, or another machine for the same one; only that is kept.
   * The first report since the start is saved in the same write, so a machine never counts without its number.
   */
  public recordRoles(nodeId: string, reports: readonly RoleReport[]): boolean {
    const row = this.#admitted(nodeId);
    if (row === undefined) return false;
    const known = row.roles ?? [];
    const roles = highestRoles(known, reports.flatMap(({ role, number, machine }) => number === undefined ? [] : [{ role, number, machine }]));
    const changed = roles !== known;
    const { start } = this.#options;
    const first = start !== undefined && row.reportedStart !== start;
    if (changed || first) this.#rows.set(nodeId, { ...row, ...(roles.length === 0 ? {} : { roles }), ...(first ? { reportedStart: start } : {}) });
    if (changed || first || this.#unsaved) this.#save();
    return changed;
  }

  /** Deletes what a removed or rejoined machine reported under its earlier credential. */
  public keepAdmitted(): void {
    if (this.#dropStale()) this.#save();
  }

  /** Settles once every write asked for so far has ended. */
  public written(): Promise<void> {
    return this.#writes;
  }

  #dropStale(): boolean {
    const stale = [...this.#rows.values()].filter((row) => row.credentialGeneration !== this.#options.admittedGeneration(row.nodeId));
    for (const { nodeId } of stale) this.#rows.delete(nodeId);
    return stale.length > 0;
  }

  /** Adds the file's rows below what was reported since. Throws for a file that exists and cannot be read or is not valid. */
  #load(): void {
    let text: string;
    try {
      text = readFileSync(this.#options.path, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { machines } = JSON.parse(text) as { machines?: unknown };
    if (!Array.isArray(machines)) throw new Error("unknown format");
    for (const saved of machines.map(rowOf)) {
      const reported = this.#rows.get(saved.nodeId);
      if (reported !== undefined && reported.credentialGeneration !== saved.credentialGeneration) continue;
      const roles = highestRoles(saved.roles, reported?.roles);
      this.#rows.set(saved.nodeId, { ...saved, ...reported, ...(roles.length === 0 ? {} : { roles }) });
    }
  }

  #save(): void {
    this.#writes = this.#writes.then(() => this.#write());
  }

  async #write(): Promise<void> {
    const { path, onDiagnostic } = this.#options;
    try {
      if (this.#unread) {
        this.#load();
        this.#unread = false;
        this.#dropStale();
      }
      await writeConfigFileAtomically(path, `${JSON.stringify({ machines: [...this.#rows.values()] })}\n`, { replaceExisting: true });
      this.#unsaved = false;
      this.#saidFailure = undefined;
    } catch (error: unknown) {
      this.#unsaved = true;
      const failure = `Machine systems and builds could not be saved to ${path}: ${String(error)}`;
      if (failure !== this.#saidFailure) onDiagnostic(failure);
      this.#saidFailure = failure;
    }
  }
}
