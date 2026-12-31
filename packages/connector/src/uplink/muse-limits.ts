import { readFileSync } from "node:fs";
import { GOOGLE_LIMITS_ASK_AGAIN_MS, museLimitsFileSchema } from "@cairn/contract/fleet";
import { cliproxyReadFailure } from "@cairn/host-service/cliproxy-management";
import type { openCliproxyMuseUsage } from "@cairn/host-service/cliproxy-muse-usage";
import { writeFileDurably } from "../durable-write.ts";
import { runEnded } from "./google-limits.ts";
type Reader = Awaited<ReturnType<typeof openCliproxyMuseUsage>>;
type Open = (signal: AbortSignal) => Promise<Reader | undefined | (Extract<Reader, object> & { close: () => Promise<unknown> })>;
type State = ReturnType<typeof museLimitsFileSchema.parse>;
export function createMuseLimits(path: string, open: Open, onDiagnostic: (message: string) => void, now = Date.now) {
  let working = false;
  const save = (state: State) => writeFileDurably(path, JSON.stringify(state), 0o600).written;
  function load(): State | "absent" | "failed" {
    try { return museLimitsFileSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      onDiagnostic(`Muse limits state unreadable (${cliproxyReadFailure(error)}).`);
      return "failed";
    }
  }
  function cached(old: State, run: Extract<State, { run: unknown }>["run"], account: string) {
    if (old.status === "moved") return now() < old.until ? "not-asked" as const : undefined;
    if (old.status !== "settled" && !runEnded(old.run, run)) {
      if (old.status === "refused") return "refused" as const;
      onDiagnostic("Muse limits stopped after an unfinished request. Restart CLIProxyAPI or remove muse-limits.json.");
      return "stopped" as const;
    }
    if (now() < old.until) return old.account === account && old.reading && old.measuredAt
      ? { ...old.reading, measuredAt: old.measuredAt } : "not-asked" as const;
    return undefined;
  }
  async function read(opened: Extract<Reader, object>, signal: AbortSignal, remainingMs: () => number) {
    const { target, account, probeMs } = opened;
    const run = { containerId: target.id, startedAt: target.startedAt };
    const old = load();
    if (old === "failed") return "failed" as const;
    if (old !== "absent") {
      const held = cached(old, run, account);
      if (held !== undefined) return held;
    }
    if (signal.aborted || remainingMs() < probeMs) {
      onDiagnostic("Muse usage skipped because the probe budget was too short.");
      return "failed" as const;
    }
    const deadline = now() + probeMs;
    const claim: State = { version: 1, until: deadline + GOOGLE_LIMITS_ASK_AGAIN_MS, run, status: "pending", account, reading: null, measuredAt: null };
    if (!save(claim)) return "failed" as const;
    const answer = await opened.probe(deadline).catch((error: unknown) => ({ error }));
    if (answer === "lost" || (typeof answer === "object" && "error" in answer)) return "stopped" as const;
    if (JSON.stringify(load()) !== JSON.stringify(claim)) return "stopped" as const;
    const reading = typeof answer === "object" ? answer : null;
    const measuredAt = reading === null ? null : new Date(now()).toISOString();
    if (!save({ ...claim, status: answer === "refused" ? "refused" : "settled", reading, measuredAt })) return "stopped" as const;
    return typeof answer === "object" ? { ...answer, measuredAt } : answer;
  }
  return async (signal: AbortSignal, remainingMs = () => Infinity) => {
    if (working) return "reading" as const;
    working = true;
    let close: (() => Promise<unknown>) | undefined;
    try {
      const opened = await open(signal);
      if (opened === undefined || typeof opened === "string") return opened ?? "not-installed";
      if ("close" in opened) close = opened.close;
      return await read(opened, signal, remainingMs);
    } catch (error) {
      const reason = cliproxyReadFailure(error);
      return reason === "container-stopped" ? reason : "failed" as const;
    } finally {
      try { await close?.(); }
      catch (error) { onDiagnostic(`Muse Docker configuration cleanup failed (${cliproxyReadFailure(error)}).`); }
      finally { working = false; }
    }
  };
}
