#!/usr/bin/env node
import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { debuglog, isDeepStrictEqual, promisify } from "node:util";
import { BACKUP_GITHUB_HTTPS_ORIGIN, GITHUB_API_ORIGIN, notificationConfigSchema } from "../packages/contract/src/config.ts";
import { emitCommandRun } from "../packages/cli/src/command-telemetry.ts";
import { publisherState } from "../packages/journeys/support/install-build.mts";
import { buildProofName } from "../packages/contract/src/build-proof.ts";
import { fetchPublishedFile } from "../packages/journeys/support/install-download.mts";
import { writeInstallJson, type InstallPlatform, type InstallStage } from "../packages/journeys/support/install-stage-receipts.mts";
import { publishNtfy } from "../packages/notify/src/delivery.ts";
import type { NotificationPublish } from "../packages/notify/src/event.ts";
import { BUILDS_TAG, RELEASE_DOWNLOADS, bootstrapKeys, buildPlace, publicKeys } from "../scripts/archive-names.mts";
import { downloadInstallJson, findInstallRun, findGreenUpdateRuns, findSlotBuild, findSlotCommits, installResult, listInstallArtifacts, readCi, readInstallEvidence, readProofRuns, readPublisherListing, buildRepository, runRepository, seconds, sha, stageName, startAndUpdate, workflow, type Ci, type Commit, type Evidence, type ProofRuns, type Result, type Run } from "./install-watch-evidence.mts";
import { confirmedAbsent, outside, record, unknownRead, type Read } from "./outside-read.mts";

const platforms: readonly InstallPlatform[] = ["macos", "windows"];
const eastern = { timeZone: "America/New_York" };
const easternDate = new Intl.DateTimeFormat("en-CA", eastern);
const easternHour = new Intl.DateTimeFormat("en-US", { ...eastern, hour: "numeric", hourCycle: "h23" });
const minute = 60_000;
const timeouts = { startHour: 2, publication: 30, dispatch: 40, run: 45, resultHour: 5, proofAfterResult: 180, proofListed: 5 };
/** How many of main's newest commits, the newest included, a night may look through for a published build. */
export const newestBuildsLimit = 20;

const causes = ["BUILD_UNPUBLISHED", "RUN_MISSING", "RESULT_MISSING", "RESULT_INVALID", "EVIDENCE_UNAVAILABLE", "SLOT_PIN_MISSING"] as const;
const dispatchRefused = "DISPATCH_REFUSED";
/** Writes a build's proof, in the public repository. */
const proofWorkflow = "build-proof.yml";
/** How often a proof that ended without its file is started again. */
const proofRestarts = 3;
type Cause = typeof causes[number];
type Outcome = Result | { outcome: "missing"; stage?: InstallStage | "before the first stage"; errorCode?: typeof dispatchRefused };
type Alert = "queued" | "not sent" | "delivered";
type Final = Outcome & { alert?: Alert; cause?: Cause };
type Slot = {
  date: string; build?: string; published: boolean; run?: Run;
  /** Main's newest commit, when `build` is an older one because that commit had no published build. */
  newestWithoutBuild?: string;
  dispatchIntent?: true; dispatchRefusal?: number; results: Partial<Record<InstallPlatform, Final>>;
};

export type Watcher = {
  head: (start: number) => Promise<string>;
  /** "pending" while a publisher may still deliver the build, false when none will. */
  published: (build: string, deadline: number) => Promise<boolean | "pending">;
  earlier: (build: string, start: number) => Promise<string[]>;
  /** Reads the CI of every commit a night may look through, in one list. */
  nightCi: (start: number) => Promise<(build: string) => Promise<Ci>>;
  buildCi: (build: string) => Promise<Ci>;
  findRun: (date: string, deadline: number) => Promise<Run | typeof confirmedAbsent>;
  dispatch: (date: string, build: string, budget: number) => Promise<number | undefined>;
  readRun: (run: Run) => Promise<(platform: InstallPlatform, build: string, deadline: number, expired: boolean) => Promise<Evidence>>;
  /** Whether the night's start and update run passed for this build. */
  updatePassed: (date: string, build: string) => Promise<boolean>;
  /** Whether the build's proof file is public. */
  proofWritten: (build: string) => Promise<boolean>;
  proofRuns: (since: number) => Promise<ProofRuns>;
  /** Starts the proof of a build; returns the status when GitHub refused. */
  startProof: (build: string) => Promise<number | undefined>;
  sendAlert?: (payload: NotificationPublish, signal: AbortSignal) => Promise<boolean>;
  step?: (name: string) => void;
  note?: (line: string) => void;
};
const refused = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 400 && Number(value) < 500 && value !== 408;
const alreadyExists = (error: NodeJS.ErrnoException) => {
  if (error.code !== "EEXIST") throw error;
  return false as const;
};
const missingFile = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
async function privateMode(path: string, kind: "file" | "directory", mode: number): Promise<boolean> {
  if (process.platform !== "win32") return !(mode & (kind === "file" ? 0o7177 : 0o7077));
  if (debuglog("child_process").enabled) return false;
  const { inspectNativeFile, isPrivateNativeReading } = await import("@cairn/host-service");
  return isPrivateNativeReading(await inspectNativeFile(path, kind), resolve(path));
}
const keysWithin = (value: object, fields: string) => Object.keys(value).every(key => fields.split(" ").includes(key));

function easternInstant(date: string, hour: number): number {
  for (let utcHour = 4; utcHour <= 10; utcHour++) {
    const instant = Date.parse(`${date}T${String(utcHour).padStart(2, "0")}:00:00Z`);
    if (easternDate.format(instant) === date && Number(easternHour.format(instant)) >= hour) return instant;
  }
  throw new Error("SLOT_TIME_INVALID");
}

function validFinal(value: unknown): boolean {
  if (!record(value)) return false;
  const { alert, cause, ...outcome } = value;
  const validAlert = alert === "queued" || alert === "not sent" || alert === "delivered";
  if (cause === undefined) return isDeepStrictEqual(installResult(outcome), outcome)
    && (validAlert || (outcome.outcome === "passed" && alert === undefined));
  if (!causes.some(code => code === cause) || !validAlert || !keysWithin(outcome, "outcome stage errorCode")) return false;
  if (outcome.errorCode !== undefined && (cause !== "RUN_MISSING" || outcome.errorCode !== dispatchRefused)) return false;
  if (outcome.outcome === "not tested") return outcome.stage === undefined && ["BUILD_UNPUBLISHED", "SLOT_PIN_MISSING", "EVIDENCE_UNAVAILABLE"].some(code => code === cause);
  return outcome.outcome === "missing" && cause !== "BUILD_UNPUBLISHED" && cause !== "SLOT_PIN_MISSING"
    && (outcome.stage === undefined || (cause !== "RUN_MISSING" && (outcome.stage === "before the first stage" || stageName(outcome.stage))));
}

// Only a published older build can carry the mark.
const validOlderMark = ({ newestWithoutBuild, published }: Record<string, unknown>) =>
  newestWithoutBuild === undefined || (sha(newestWithoutBuild) && published === true);

async function readSlot(path: string, date: string): Promise<Slot | typeof confirmedAbsent> {
  const metadata = await outside(() => lstat(path), missingFile);
  if (metadata.kind === "absent") return confirmedAbsent;
  if (metadata.kind === "unknown") throw new Error("SLOT_STATE_INVALID");
  const info = metadata.value;
  if (!info.isFile() || !await privateMode(path, "file", info.mode) || info.size > 4096) throw new Error("SLOT_STATE_INVALID");
  const slot: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!record(slot) || !keysWithin(slot, "date build published run dispatchIntent dispatchRefusal results newestWithoutBuild") || slot.date !== date
    || !validOlderMark(slot)
    || typeof slot.published !== "boolean" || !record(slot.results) || !keysWithin(slot.results, "macos windows") || !Object.values(slot.results).every(validFinal)
    || (slot.dispatchIntent !== undefined && slot.dispatchIntent !== true) || (slot.dispatchRefusal !== undefined && !refused(slot.dispatchRefusal)))
    throw new Error("SLOT_STATE_INVALID");
  if (slot.run !== undefined && (!record(slot.run) || !keysWithin(slot.run, "id harness") || !sha(slot.run.harness) || !/^[1-9][0-9]*$/u.test(String(slot.run.id)) || typeof slot.run.id !== "string"))
    throw new Error("SLOT_STATE_INVALID");
  if (slot.published ? !sha(slot.build) : slot.run !== undefined || slot.dispatchIntent !== undefined || slot.dispatchRefusal !== undefined)
    throw new Error("SLOT_STATE_INVALID");
  const results = Object.values(slot.results).filter(record);
  const allowed = slot.run ? [undefined, "RESULT_MISSING", "RESULT_INVALID", "EVIDENCE_UNAVAILABLE"]
    : slot.published ? ["RUN_MISSING", "EVIDENCE_UNAVAILABLE"] : slot.build ? ["BUILD_UNPUBLISHED", "EVIDENCE_UNAVAILABLE"] : ["SLOT_PIN_MISSING"];
  if ((slot.build !== undefined && !sha(slot.build)) || (!slot.run && results.length === 1) || (!slot.build && results.length !== 2)
    || results.some(value => !allowed.some(cause => cause === value.cause))) throw new Error("SLOT_STATE_INVALID");
  return slot as Slot;
}

const final = (result: Outcome, cause?: Cause, recovered = false): Final => ({
  ...result, ...((result.outcome !== "passed" || recovered) && { alert: "queued" }), ...(cause && { cause }),
});

export async function watchInstallSlot(directory: string, io: Watcher, clock = Date.now): Promise<Slot | undefined> {
  const date = easternDate.format(clock());
  const errors: unknown[] = [];
  const read = async (night: string) => {
    const file = `${night}.json`;
    const reading = await outside(() => readSlot(join(directory, file), night), missingFile);
    if (reading.kind === "found") return reading.value;
    if (reading.kind === "absent") return confirmedAbsent;
    errors.push(new SlotReadError(file));
    return undefined;
  };
  let olderSlots: Promise<Slot[]> | undefined;
  const history = () => olderSlots ??= readSlotHistory(directory, date, read, errors);
  let saved: Slot | undefined;
  // Delivery can use only results that survived the last slot write.
  const remember = (slot: Slot) => { saved = structuredClone(slot); };
  const slot = await recordInstallSlot(directory, date, io, clock, { read, remember, history }).catch((error: unknown) => {
    errors.push(error);
    return undefined;
  });
  const older = await history();
  if (io.sendAlert) {
    io.step?.("Send Install alerts");
    await sendPendingAlerts(directory, saved ? [...older, saved] : older, io.sendAlert).catch((error: unknown) => errors.push(error));
  }
  const night = saved ?? slot;
  if (night) await startNightProof(directory, night, io, clock).catch((error: unknown) => errors.push(error));
  if (errors.length > 1) throw new AggregateError(errors, "Install watcher tick failed");
  if (errors.length === 1) throw errors[0];
  return slot && (saved ?? slot);
}

const unreadProof = "PROOF_EVIDENCE_UNAVAILABLE";

/** Undefined when CI has passed, otherwise the line for the log, empty when there is nothing to say yet. */
async function ciBlocked(build: string, io: Watcher, late: boolean): Promise<string | undefined> {
  io.step?.("Read CI");
  const ci = await outside(() => io.buildCi(build));
  if (ci.kind !== "found") return unreadProof;
  if (ci.value.state === "going") return late ? "PROOF_CI_NOT_FINISHED" : "";
  if (ci.value.state === "none") return "PROOF_CI_NOT_PASSED no run";
  return ci.value.state === "ended" ? `PROOF_CI_NOT_PASSED run ${ci.value.run} ${ci.value.conclusion}` : undefined;
}

async function firstStartBlocked({ date, build, io }: NightProof, late: boolean): Promise<string | undefined> {
  const ci = await ciBlocked(build, io, late);
  if (ci !== undefined) return ci;
  io.step?.("Read update run");
  const passed = await outside(() => io.updatePassed(date, build));
  if (passed.kind !== "found") return unreadProof;
  if (passed.value) return undefined;
  return late ? "PROOF_UPDATE_NOT_PASSED" : "";
}

function readNightProofs({ date, io }: NightProof): Promise<Read<ProofRuns>> {
  io.step?.("Read build proof runs");
  return outside(() => io.proofRuns(easternInstant(date, timeouts.startHour)));
}

const notWritten = (last: ProofRuns["last"]) => `PROOF_NOT_WRITTEN ${last ? `run ${last.run} ${last.conclusion}` : "no run"}`;

async function restartBlocked(night: NightProof): Promise<string | undefined> {
  const { build, io, marks, directory, clock } = night;
  const runs = await readNightProofs(night);
  if (runs.kind !== "found") return unreadProof;
  if (runs.value.open) return "";
  const unlisted = runs.value.started < marks.length, mark = join(directory, marks.at(-1)!);
  if (unlisted) {
    if (clock() - Number(await readFile(mark, "utf8")) < timeouts.proofListed * minute) return "";
    // GitHub never made this start, so it uses up no try.
    await rm(mark);
    marks.pop();
  }
  if (marks.length > proofRestarts) return "";
  const ci = await ciBlocked(build, io, false);
  if (ci === undefined) io.note?.(notWritten(unlisted ? undefined : runs.value.last));
  return ci;
}

/** What the log says when the night's time runs out without a proof file. */
async function unfinishedProof(night: NightProof): Promise<string | undefined> {
  if (night.marks.length === 0) return firstStartBlocked(night, true);
  const runs = await readNightProofs(night);
  if (runs.kind !== "found") return unreadProof;
  return runs.value.open ? "PROOF_NOT_FINISHED" : notWritten(runs.value.last);
}

/** `marks` are the files of the starts made so far, each with its time. */
type NightProof = { directory: string; date: string; build: string; io: Watcher; clock: () => number; marks: string[] };

/** GitHub's own timer starts the proof hours late, so the watcher starts it when everything the night tests has passed. */
async function startNightProof(directory: string, { date, build, results }: Slot, io: Watcher, clock: () => number): Promise<void> {
  if (!build || platforms.some(platform => results[platform]?.outcome !== "passed")) return;
  // The night is settled: its proof file exists, or the time for it ran out.
  const settled = `${date}.proof`;
  const settle = () => writeFile(join(directory, settled), "", { flag: "wx", mode: 0o600, flush: true }).then(() => true, alreadyExists);
  const files = await readdir(directory);
  if (files.includes(settled)) return;
  const night: NightProof = { directory, date, build, io, clock, marks: files.filter(file => file.startsWith(`${settled}-start-`)).sort() };
  const end = easternInstant(date, timeouts.resultHour) + timeouts.proofAfterResult * minute;
  io.step?.("Look for the build proof");
  const written = await outside(() => io.proofWritten(build));
  if (clock() >= end) {
    const reason = written.kind !== "found" ? unreadProof : written.value ? undefined : await unfinishedProof(night);
    if (await settle() && reason) io.note?.(reason);
    return;
  }
  if (written.kind !== "found") { io.note?.(unreadProof); return; }
  if (written.value) {
    // A proof that still runs can take its file back.
    const runs = await readNightProofs(night);
    if (runs.kind !== "found") io.note?.(unreadProof);
    else if (!runs.value.open) await settle();
    return;
  }
  const blocked = night.marks.length > 0 ? await restartBlocked(night) : await firstStartBlocked(night, false);
  if (blocked) io.note?.(blocked);
  if (blocked === undefined && clock() < end) await startProof(night, join(directory, `${settled}-start-${night.marks.length + 1}`));
}

async function startProof({ build, io, clock }: NightProof, mark: string): Promise<void> {
  // Another tick that runs now has made this start.
  if (!await writeFile(mark, String(clock()), { flag: "wx", mode: 0o600, flush: true }).then(() => true, alreadyExists)) return;
  io.step?.("Start build proof");
  // The mark stays when the answer is lost: GitHub may have made the start.
  const status = await io.startProof(build).catch((error: unknown) => { throw new Error("PROOF_NOT_STARTED", { cause: error }); });
  if (status === undefined) return;
  await rm(mark);
  throw new Error("PROOF_NOT_STARTED", { cause: new Error(`HTTP ${status}`) });
}

class SlotReadError extends Error {
  constructor(file: string) { super(`SLOT_STATE_INVALID ${file}`); }
}

type SlotReader = (date: string) => Promise<Slot | typeof confirmedAbsent | undefined>;
type SlotHistory = () => Promise<Slot[]>;
type TickSlots = { read: SlotReader; remember: (slot: Slot) => void; history: SlotHistory };

async function recordInstallSlot(directory: string, date: string, io: Watcher, clock: () => number,
  { read, remember, history }: TickSlots): Promise<Slot | undefined> {
  const start = easternInstant(date, timeouts.startHour);
  io.step?.("Read slot state");
  const current = await read(date);
  if (current && current !== confirmedAbsent) remember(current);
  if (current === undefined || clock() < start) return undefined;
  const file = `${date}.json`;
  const publication = start + timeouts.publication * minute;
  let slot = current;
  if (slot === confirmedAbsent) {
    io.step?.("Pin main");
    const head = clock() < publication ? await outside(() => io.head(start)) : undefined;
    const missing = final({ outcome: "not tested" }, "SLOT_PIN_MISSING");
    const seed: Slot = { date, published: false, results: {} };
    if (clock() >= publication) seed.results = { macos: missing, windows: missing };
    else if (head?.kind === "found" && sha(head.value)) seed.build = head.value;
    else return seed;
    // Keep a late tick from replacing a pin that another tick already saved.
    const created = await writeInstallJson(directory, file, seed, { flush: true, createOnly: true }).then(() => true, alreadyExists);
    const pinned = created ? seed : await read(date);
    if (pinned === undefined) return undefined;
    if (pinned === confirmedAbsent) throw new SlotReadError(file);
    slot = pinned;
    remember(slot);
  }
  if (!slot.build || platforms.every(platform => slot.results[platform])) return slot;
  const save = async () => {
    await writeInstallJson(directory, file, slot, { flush: true });
    remember(slot);
  };
  const finish = async (result: Final) => {
    for (const platform of platforms) slot.results[platform] ??= result;
    await save();
    return slot;
  };
  const intent = join(directory, `${date}.intent`);
  return followSlot({ slot, build: slot.build, io, clock, publication, dispatch: start + timeouts.dispatch * minute,
    run: start + timeouts.run * minute, start, result: easternInstant(date, timeouts.resultHour), save, finish, intent, history });
}

type Tick = { slot: Slot; build: string; io: Watcher; clock: () => number; publication: number; dispatch: number; run: number; start: number; result: number;
  save: () => Promise<void>; finish: (outcome: Final) => Promise<Slot>; intent: string; history: SlotHistory };

type Publication = "built" | "pending" | "absent" | "unread" | "no CI";
type ReadCi = (build: string) => Promise<Ci>;

async function publication(io: Watcher, build: string, deadline: number, readBuildCi?: ReadCi): Promise<Publication> {
  if (readBuildCi) {
    const ci = await outside(() => readBuildCi(build));
    if (ci.kind !== "found") return "unread";
    if (ci.value.state === "none" || ci.value.state === "ended") return "no CI";
  }
  const state = await outside(async () => {
    const value = await io.published(build, deadline);
    return value === false ? confirmedAbsent : value;
  });
  if (state.kind !== "found") return state.kind === "absent" ? "absent" : "unread";
  return state.value === true ? "built" : "pending";
}

type Choice = { build?: string; newestWithoutBuild: boolean; unread: boolean };

/**
 * Main's newest published build, newest first; with `readBuildCi`, only one whose CI passed or still runs. Before the
 * deadline a commit that may still have one, pending or unread, is never passed over: undefined asks again on the next tick.
 */
async function choosePublished({ io, start, publication: deadline }: Tick, newest: string, due: boolean, readBuildCi?: ReadCi): Promise<Choice | undefined> {
  const builds = [newest];
  const choice: Choice = { newestWithoutBuild: false, unread: false };
  for (const [index, build] of builds.entries()) {
    const state = await publication(io, build, deadline, readBuildCi);
    if (state === "built") return { ...choice, build };
    if (state !== "absent" && state !== "no CI" && !due) return undefined;
    choice.unread ||= state === "unread";
    if (index > 0) continue;
    const newestBuild = state === "no CI" ? await publication(io, newest, deadline) : state;
    choice.newestWithoutBuild = newestBuild === "absent" || (newestBuild === "pending" && due);
    const listed = await outside(() => io.earlier(newest, start));
    if (listed.kind === "found") builds.push(...listed.value);
    else if (!due) return undefined;
    else choice.unread = true;
  }
  return choice;
}

/** Without a build that can still get its proof, the night tests main's newest published build and says so. */
async function chooseBuild(tick: Tick, newest: string, due: boolean): Promise<Choice | undefined> {
  const ci = await outside(() => tick.io.nightCi(tick.start));
  if (ci.kind !== "found" && !due) return undefined;
  const withCi = ci.kind === "found" ? await choosePublished(tick, newest, due, ci.value) : undefined;
  if (withCi?.build || (ci.kind === "found" && withCi === undefined)) return withCi;
  const choice = await choosePublished(tick, newest, due);
  const taken = choice?.build;
  if (!taken) return choice;
  const read = ci.kind === "found" ? await outside(() => ci.value(taken)) : ci;
  if (read.kind !== "found") tick.io.note?.(`BUILD_CI_UNAVAILABLE ${taken}`);
  else if (read.value.state === "none" || read.value.state === "ended") tick.io.note?.(`BUILD_WITHOUT_CI ${taken}`);
  return choice;
}

async function followSlot(tick: Tick): Promise<Slot> {
  const { slot, io, clock, publication, save, finish } = tick;
  let { build } = tick;
  if (!slot.published) {
    io.step?.("Check build publication");
    const due = clock() >= publication;
    const choice = await chooseBuild(tick, build, due);
    if (!choice) return slot;
    if (!choice.build) return due
      ? finish(final({ outcome: "not tested" }, choice.unread ? "EVIDENCE_UNAVAILABLE" : "BUILD_UNPUBLISHED")) : slot;
    if (choice.build !== build) {
      if (choice.newestWithoutBuild) slot.newestWithoutBuild = build;
      slot.build = build = choice.build;
    }
    slot.published = true;
    await save();
  }
  return slot.run ? reconcile({ ...tick, build }, slot.run) : adoptRun({ ...tick, build });
}

async function adoptRun(tick: Tick, mayDispatch = true): Promise<Slot> {
  const { slot, io, clock, run, dispatch, build, save, finish, intent } = tick;
  io.step?.("Find Install run");
  const due = clock() >= run, found = await outside(() => io.findRun(slot.date, run));
  if (found.kind === "found") {
    slot.run = found.value;
    await save();
    return reconcile(tick, found.value);
  }
  if (due) {
    if (found.kind === "unknown") return finish(final({ outcome: "missing" }, "EVIDENCE_UNAVAILABLE"));
    const reply = await outside(() => readFile(intent, "utf8"), missingFile);
    if (reply.kind === "unknown") throw new Error(reply.code);
    const errorCode = (reply.kind === "found" && reply.value === dispatchRefused) || slot.dispatchRefusal ? dispatchRefused : undefined;
    return finish(final({ outcome: "missing", ...(errorCode && { errorCode }) }, "RUN_MISSING"));
  }
  if (!mayDispatch || found.kind !== "absent" || clock() >= dispatch || slot.dispatchIntent || slot.dispatchRefusal) return slot;
  io.step?.("Dispatch Install run");
  // With no claim handoff, a stale run list cannot authorize another dispatch.
  if (!await writeFile(intent, "", { flag: "wx", mode: 0o600, flush: true }).then(() => true, alreadyExists))
    return adoptRun(tick, false);
  const budget = dispatch - clock();
  if (budget > 0 && refused(await io.dispatch(slot.date, build, budget))) await appendFile(intent, dispatchRefused, { flush: true });
  return slot;
}

async function reconcile({ slot, build, io, clock, result, save, finish, history }: Tick, run: Run): Promise<Slot> {
  io.step?.("Read platform evidence");
  const due = clock() >= result, artifacts = await outside(() => io.readRun(run));
  if (artifacts.kind !== "found") return due ? finish(final({ outcome: "missing" }, "EVIDENCE_UNAVAILABLE")) : slot;
  for (const platform of platforms) {
    if (slot.results[platform]) continue;
    const read = await outside(() => artifacts.value(platform, build, result, due));
    const evidence: Evidence = read.kind === "found" ? read.value : unknownRead;
    if (evidence.kind !== "found" && !due) continue;
    const recovered = evidence.kind === "found" && evidence.value.outcome === "passed"
      && wasFailing(await history(), platform);
    slot.results[platform] = evidence.kind === "found" ? final(evidence.value, undefined, recovered) : final({
      outcome: "missing", stage: evidence.lastStage ?? "before the first stage",
    }, evidence.kind === "absent" ? "RESULT_MISSING" : "EVIDENCE_UNAVAILABLE");
    await save();
  }
  return slot;
}

async function readSlotHistory(directory: string, date: string, read: SlotReader, errors: unknown[]): Promise<Slot[]> {
  const listing = await outside(() => readdir(directory));
  if (listing.kind !== "found") {
    errors.push(new Error("SLOT_HISTORY_UNAVAILABLE"));
    return [];
  }
  const history: Slot[] = [];
  for (const file of listing.value.sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(file)) continue;
    const night = file.slice(0, -5);
    if (night >= date) break;
    const slot = await read(night);
    if (slot && slot !== confirmedAbsent) history.push(slot);
  }
  return history;
}

function wasFailing(history: Slot[], platform: InstallPlatform): boolean {
  const outcome = history.findLast(slot => slot.results[platform])?.results[platform]?.outcome;
  return outcome !== undefined && outcome !== "passed";
}

const missingProof = {
  BUILD_UNPUBLISHED: "build unpublished",
  SLOT_PIN_MISSING: "build not selected",
  RUN_MISSING: "run missing",
  RESULT_MISSING: "result missing",
  RESULT_INVALID: "result invalid",
  EVIDENCE_UNAVAILABLE: "proof unavailable",
} satisfies Record<Cause, string>;

const failureReasons = new Map([
  ["INSTALL_NOT_STARTED", "installer startup failure"],
  ["ACCESS_INSTALL_FAILED", "installer error"],
  ["ACCESS_HEALTH_UNAVAILABLE", "health check unavailable"],
  ["ACCESS_HEALTH_RESPONSE", "health check error"],
]);

function alertMessage(slot: Slot, result: Final): string {
  if (result.outcome === "passed") return "Install check recovered";
  const stage = !result.stage ? (slot.run ? "before the first stage" : "before the run")
    : result.stage === "before the first stage" ? result.stage : `at ${result.stage}`;
  const reason = result.errorCode === dispatchRefused ? "dispatch refused"
    : result.cause ? missingProof[result.cause]
    : result.outcome === "failed" ? failureReasons.get(result.errorCode ?? "") ?? "see the run"
    : "check" in result && result.check ? `${result.check} proof missing` : "stage proof missing";
  const outcome = result.outcome === "failed" ? "Failed" : result.outcome === "missing" ? "Missing" : "Not tested";
  return `${outcome} ${stage} (${reason})`;
}

function installAlert(slot: Slot, platform: InstallPlatform, result: Final): NotificationPublish {
  const name = platform === "macos" ? "macOS" : "Windows";
  return {
    title: `${name} Install, ${slot.date}`, message: `${alertMessage(slot, result)}${slot.newestWithoutBuild ? ", newest main has no build" : ""}`,
    click: `${BACKUP_GITHUB_HTTPS_ORIGIN}/${runRepository}/actions/${slot.run ? `runs/${slot.run.id}` : `workflows/${workflow}`}`,
  };
}

async function publishAlert(send: NonNullable<Watcher["sendAlert"]>, payload: NotificationPublish, budget: AbortSignal): Promise<"delivered" | "not sent"> {
  const signal = AbortSignal.any([budget, AbortSignal.timeout(5_000)]);
  const accepted = !signal.aborted && await Promise.resolve().then(() => send(payload, signal)).catch(() => false);
  return accepted === true ? "delivered" : "not sent";
}

function latestFailureDates(slots: Slot[]): Map<InstallPlatform, string | undefined> {
  return new Map(platforms.map(platform => [platform, slots.findLast(slot => {
    const outcome = slot.results[platform]?.outcome;
    return outcome !== undefined && outcome !== "passed";
  })?.date]));
}

async function updatePendingAlert(slot: Slot, platform: InstallPlatform, newerFailure: string | undefined,
  undelivered: Set<InstallPlatform>, publish: (payload: NotificationPublish) => Promise<"delivered" | "not sent">): Promise<boolean> {
  const result = slot.results[platform];
  if (!result?.alert || result.alert === "delivered") return false;
  const updated = { ...result };
  const superseded = result.outcome === "passed" && newerFailure !== undefined && newerFailure > slot.date;
  if (superseded) delete updated.alert;
  else {
    if (result.outcome === "passed" && undelivered.has(platform)) return false;
    updated.alert = await publish(installAlert(slot, platform, result));
    if (updated.alert === "not sent") undelivered.add(platform);
  }
  if (updated.alert === result.alert) return false;
  slot.results[platform] = updated;
  return true;
}

async function sendPendingAlerts(directory: string, slots: Slot[], send: NonNullable<Watcher["sendAlert"]>): Promise<void> {
  const latestFailure = latestFailureDates(slots);
  const undelivered = new Set<InstallPlatform>();
  const budget = AbortSignal.timeout(20_000);
  const publish = (payload: NotificationPublish) => publishAlert(send, payload, budget);
  for (const slot of slots) {
    for (const platform of platforms) {
      if (await updatePendingAlert(slot, platform, latestFailure.get(platform), undelivered, publish)) {
        await writeInstallJson(directory, `${slot.date}.json`, slot, { flush: true });
      }
    }
  }
  if (undelivered.size) throw new Error("WATCH_ALERTS_NOT_SENT");
}

async function sendPhoneAlert(payload: NotificationPublish, signal: AbortSignal): Promise<boolean> {
  const directory = process.env.CAIRN_INSTALL_WATCH_STATE;
  if (!directory) return false;
  const path = join(directory, "ntfy.json");
  const info = await lstat(path);
  if (!info.isFile() || info.size > 4096 || !await privateMode(path, "file", info.mode)) return false;
  const settings = notificationConfigSchema.shape.ntfy.safeParse(JSON.parse(await readFile(path, "utf8")));
  return settings.success && (await publishNtfy(settings.data, payload, signal)).accepted;
}

const execute = promisify(execFile);
export function github(args: string[], timeout = 30_000): Promise<string> {
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding?: unknown, callback?: unknown) => typeof chunk === "string" && /^CHILD_PROCESS \d+:/u.test(chunk)
    ? true : Reflect.apply(stderr, undefined, [chunk, encoding, callback]) as boolean;
  try { return execute("gh", args, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }).then(result => result.stdout); }
  finally { process.stderr.write = stderr; }
}

export function buildPublication(missing: string, publisher: Awaited<ReturnType<typeof publisherState>>): boolean | "pending" {
  if (publisher === "verified" && !missing) return true;
  return publisher !== "unavailable" && "pending";
}

/**
 * The first build file `downloads` does not serve yet, or "" when all four are served. Only a release download may redirect,
 * once, to a GitHub asset host; any other status or redirect throws. The downloads host gets a nonce past cached 404s.
 */
export async function unpublishedBuildFile(downloads: string, build: string, signal: AbortSignal, nonce: string, request: typeof fetch = fetch): Promise<string> {
  const bounded: typeof fetch = (input, init) => request(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  const place = buildPlace(downloads, build);
  for (const key of [...Object.values(publicKeys(build, place)), ...Object.values(bootstrapKeys(build, place))]) {
    const url = `${downloads.replace(/\/$/u, "")}/${key}`;
    const response = await fetchPublishedFile(url.startsWith(`${RELEASE_DOWNLOADS}/`) ? url : `${url}?verify=${nonce}`, bounded);
    await response.body?.cancel();
    if (response.status === 200) continue;
    const missing = `Install build is not published: ${url} (HTTP ${response.status})`;
    if (response.status === 404) return missing;
    throw new Error(missing);
  }
  return "";
}

/** Read from the public download, which GitHub does not count against the account's request limit. */
export async function isProofWritten(build: string, request: typeof fetch = fetch): Promise<boolean> {
  const signal = AbortSignal.timeout(15_000);
  const response = await fetchPublishedFile(`${RELEASE_DOWNLOADS}/${BUILDS_TAG}/${buildProofName(build)}`, (input, init) => request(input, { ...init, signal }));
  await response.body?.cancel();
  if (response.status !== 200 && response.status !== 404) throw new Error(`Cannot read the build proof (HTTP ${response.status})`);
  return response.status === 200;
}

/** Starts a workflow on main; returns the status when GitHub refused, and throws when its answer is not known. */
async function startWorkflow(command: typeof github, repository: string, file: string, inputs: Record<string, string>, limit: number): Promise<number | undefined> {
  try {
    await command(["api", "--include", "--method", "POST", `repos/${repository}/actions/workflows/${file}/dispatches`,
      "-f", "ref=main", ...Object.entries(inputs).flatMap(([name, value]) => ["-f", `inputs[${name}]=${value}`])], limit);
  } catch (error) {
    const { stdout, killed } = error as { stdout?: unknown; killed?: boolean };
    const status = Number(!killed && typeof stdout === "string" && /^HTTP\/[^ ]+ (4[0-9]{2})\b/u.exec(stdout)?.[1]);
    if (refused(status)) return status;
    throw new Error("DISPATCH_UNCONFIRMED");
  }
  return undefined;
}

const githubHost = new URL(BACKUP_GITHUB_HTTPS_ORIGIN).hostname;
async function readRunResults(command: typeof github, run: Run): ReturnType<Watcher["readRun"]> {
  const artifacts = await listInstallArtifacts(command, run);
  const download = (name: string, file: string) => downloadInstallJson(command, run, name, file, `${githubHost}/${runRepository}`);
  return (platform, build, deadline, expired) => readInstallEvidence(download, run, artifacts, platform, build, deadline, expired);
}
function githubWatcher(downloads: string, step: Watcher["step"], command: typeof github = github): Watcher {
  let listed: Promise<Commit[]> | undefined;
  const commits = (start: number) => listed ??= findSlotCommits(command, start, newestBuildsLimit);
  return {
    ...(step && { step }),
    head: start => findSlotBuild(command, start),
    published: async (build, deadline) => {
      const until = Date.now() + 15_000, signal = AbortSignal.timeout(15_000);
      const missing = await unpublishedBuildFile(downloads, build, signal, String(Date.now()));
      return buildPublication(missing, await publisherState(build, { repository: buildRepository, apiUrl: GITHUB_API_ORIGIN, downloads }, signal, fetch,
        url => readPublisherListing(args => command(args, Math.max(1, until - Date.now())), url, deadline)));
    },
    earlier: async (build, start) => {
      const builds = (await commits(start)).map(commit => commit.build);
      return builds.slice(builds.indexOf(build) + 1);
    },
    nightCi: async start => readCi(command, { created: `>=${seconds(Math.min(...(await commits(start)).map(({ committed }) => committed)))}` }),
    buildCi: async build => (await readCi(command, { head_sha: build }))(build),
    proofWritten: build => isProofWritten(build),
    proofRuns: since => readProofRuns(command, proofWorkflow, since),
    dispatch: (date, build, budget) => startWorkflow(command, runRepository, workflow, { slot: date, "install-build": build }, Math.min(budget, 30_000)),
    findRun: (date, deadline) => findInstallRun(command, date, deadline),
    readRun: run => readRunResults(command, run),
    updatePassed: async (date, build) => {
      let unread = false;
      for (const run of await findGreenUpdateRuns(command, date)) {
        const read = await readRunResults(command, run);
        const results = await Promise.all(startAndUpdate.platforms.map(platform => read(platform, build, Infinity, false)));
        if (results.every(result => result.kind === "found" && result.value.outcome === "passed")) return true;
        unread ||= results.some(result => result.kind === "unknown");
      }
      if (unread) throw new Error("UPDATE_RESULT_UNAVAILABLE");
      return false;
    },
    startProof: build => startWorkflow(command, buildRepository, proofWorkflow, { commit: build }, 30_000),
    note: line => { console.error(line); },
    sendAlert: sendPhoneAlert,
  };
}

function watchErrorCode(error: unknown): string {
  if (error instanceof SlotReadError) return error.message;
  return error instanceof Error && /^(?:SLOT_(?:TIME_INVALID|STATE_INVALID|HISTORY_UNAVAILABLE|DIRECTORY_INVALID)|WATCH_CONFIG_MISSING|WATCH_ALERTS_NOT_SENT|DISPATCH_UNCONFIRMED|PROOF_NOT_STARTED)$/u.test(error.message)
    ? error.message + (error.cause instanceof Error && /^HTTP 4[0-9]{2}$/u.test(error.cause.message) ? ` ${error.cause.message}` : "") : "WATCH_TICK_FAILED";
}

export async function runInstallTick(directory: string, io: Watcher, clock = Date.now,
  report: (diagnostic: string) => void = console.error): Promise<number> {
  try {
    await watchInstallSlot(directory, io, clock);
    return 0;
  } catch (error) {
    const errors: unknown[] = error instanceof AggregateError ? error.errors : [error];
    for (const failure of errors) report(watchErrorCode(failure));
    return 1;
  }
}

export async function runWatcherEntry(
  environment: NodeJS.ProcessEnv = process.env,
  step?: Watcher["step"],
  run = runInstallTick,
  command = github,
): Promise<number> {
  const { CAIRN_INSTALL_WATCH_STATE: directory, CAIRN_INSTALL_DOWNLOADS: downloads } = environment;
  if (!directory || !downloads) throw new Error("WATCH_CONFIG_MISSING");
  const url = new URL(downloads);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("WATCH_CONFIG_MISSING");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const state = await lstat(directory);
  if (!state.isDirectory() || !await privateMode(directory, "directory", state.mode)) throw new Error("SLOT_DIRECTORY_INVALID");
  return run(directory, githubWatcher(downloads, step, command));
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  const elapsed = () => Math.floor(Number(process.hrtime.bigint() - started) / 1_000_000_000);
  let step = "Read configuration";
  const progress = setInterval(() => console.error(`${step} (${elapsed()}s)`), 2_000).unref();
  try {
    exitCode = await runWatcherEntry(process.env, name => { step = name; });
  } catch (error) {
    console.error(watchErrorCode(error));
  } finally {
    clearInterval(progress);
    await emitCommandRun("install-watcher.mts", started, exitCode, process.env);
    process.exitCode = exitCode;
  }
}
