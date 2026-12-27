import { readFileSync } from "node:fs";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { compareRoleNumber, recordedRolesOf, reportedOs, type MachineOs, type RecordedRole, type RoleReport } from "@cairn/contract/fleet";

/** What a machine's newest hello said about itself. Without `os`, the machine never reported its system. */
export type MachineReport = Readonly<{ os?: MachineOs | undefined; build: string }>;
export type MachineReportsOptions = Readonly<{
  path: string;
  /** The generation of the credential a machine is admitted under now; undefined for one that is not admitted. */
  admittedGeneration: (nodeId: string) => number | undefined;
  onDiagnostic: (message: string) => void;
}>;

type Row = MachineReport & Readonly<{ nodeId: string; credentialGeneration: number;
  /** The highest number this machine reported for each role. */
  roles?: readonly RecordedRole[] }>;

function rowOf(value: unknown): Row {
  const { nodeId, credentialGeneration, os, build, roles } = value as Record<string, unknown>;
  const known = recordedRolesOf(roles);
  if (typeof nodeId !== "string" || typeof credentialGeneration !== "number" || typeof build !== "string" || (roles !== undefined && known === undefined)) throw new Error("unknown format");
  return { nodeId, credentialGeneration, ...reportedOs(os), build, ...(known === undefined ? {} : { roles: known }) };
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
  /** The file exists and could not be read, so its rows are unknown and nothing may be written over it. */
  #unread = false;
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
    const { os, build } = row;
    return { ...(os === undefined ? {} : { os }), build };
  }

  #admitted(nodeId: string): Row | undefined {
    const row = this.#rows.get(nodeId);
    return row?.credentialGeneration === this.#options.admittedGeneration(nodeId) ? row : undefined;
  }

  /** A report without a system keeps the known one, which cannot change; the build always follows the newest hello. */
  public record(nodeId: string, credentialGeneration: number, report: MachineReport): void {
    if (credentialGeneration !== this.#options.admittedGeneration(nodeId)) return;
    const known = this.#admitted(nodeId);
    const os = report.os ?? known?.os;
    const { build } = report;
    if (!this.#unsaved && known !== undefined && known.os === os && known.build === build) return;
    this.#rows.set(nodeId, { ...known, nodeId, credentialGeneration, ...(os === undefined ? {} : { os }), build });
    this.#save();
  }

  /** Keeps a higher number only. Whether a save was asked for. */
  public recordRoles(nodeId: string, reports: readonly RoleReport[]): boolean {
    const row = this.#admitted(nodeId);
    if (row === undefined) return false;
    const known = row.roles ?? [];
    const newer = reports.flatMap(({ role, number, machine }) => number === undefined
      || compareRoleNumber(known.find((one) => one.role === role), { number, machine }) !== "newer" ? [] : [{ role, number, machine }]);
    if (newer.length === 0 && !this.#unsaved) return false;
    const roles = [...known.filter((one) => !newer.some(({ role }) => role === one.role)), ...newer];
    if (newer.length > 0) this.#rows.set(nodeId, { ...row, roles });
    this.#save();
    return true;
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

  /** Adds the file's rows below what was reported since. Throws only for a file that exists and cannot be read. */
  #load(): void {
    const { path, onDiagnostic } = this.#options;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const { machines } = JSON.parse(text) as { machines?: unknown };
      if (!Array.isArray(machines)) throw new Error("unknown format");
      for (const saved of machines.map(rowOf)) {
        const reported = this.#rows.get(saved.nodeId);
        const sameCredential = reported?.credentialGeneration === saved.credentialGeneration;
        this.#rows.set(saved.nodeId, reported === undefined || sameCredential ? { ...saved, ...reported } : reported);
      }
    } catch (error: unknown) {
      onDiagnostic(`Machine systems and builds in ${path} are not valid; each machine's next connection saves them again: ${String(error)}`);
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
    } catch (error: unknown) {
      this.#unsaved = true;
      onDiagnostic(`Machine systems and builds could not be saved to ${path}: ${String(error)}`);
    }
  }
}
