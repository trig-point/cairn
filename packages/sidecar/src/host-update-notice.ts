import { readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { UpdateNoticeMessage } from "@cairn/contract";
import { UPDATE_NOTICE_FILE_NAME } from "@cairn/contract/host-state-list";

/** Tells open pages that the update program is about to stop this host. */
export class HostUpdateNotice {
  private readonly listeners = new Set<(message: UpdateNoticeMessage) => void>();
  private current: UpdateNoticeMessage | undefined;
  private watcher: FSWatcher | undefined;
  private readonly directory: string;
  private readonly startedAt: number;
  private readonly onDiagnostic: (error: unknown) => void;

  public constructor(directory: string, onDiagnostic: (error: unknown) => void, startedAt: number = Date.now()) {
    this.directory = directory;
    this.onDiagnostic = onDiagnostic;
    this.startedAt = startedAt;
  }

  public start(): void {
    try {
      this.watcher = watch(this.directory, (_event, name) => { if (name === null || name === UPDATE_NOTICE_FILE_NAME) this.refresh(); });
      this.watcher.on("error", this.onDiagnostic);
    } catch (error) {
      this.onDiagnostic(error);
    }
    this.refresh();
  }

  public close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.listeners.clear();
  }

  public subscribe(listener: (message: UpdateNoticeMessage) => void): () => void {
    this.listeners.add(listener);
    if (this.current !== undefined) listener(this.current);
    return () => { this.listeners.delete(listener); };
  }

  public refresh(): void {
    const next = this.read();
    if (next === "unreadable" || JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    const message: UpdateNoticeMessage = next ?? { type: "update.notice", state: "ended" };
    for (const listener of this.listeners) listener(message);
  }

  private read(): UpdateNoticeMessage | "unreadable" | undefined {
    try {
      const notice = JSON.parse(readFileSync(join(this.directory, UPDATE_NOTICE_FILE_NAME), "utf8")) as { writtenAt?: unknown; usualSeconds?: unknown };
      // One written before this process is about the update that started it.
      if (typeof notice.writtenAt !== "string" || !(Date.parse(notice.writtenAt) >= this.startedAt)) return undefined;
      const usual = notice.usualSeconds;
      return { type: "update.notice", state: "begins", ...(typeof usual === "number" && Number.isInteger(usual) && usual > 0 ? { usualSeconds: usual } : {}) };
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
      // A half-written file is read again on its next change.
      this.onDiagnostic(error);
      return "unreadable";
    }
  }
}
