import { posix } from "node:path";
import { HERDR_DEFAULT_SESSION_LABEL, HERDR_SESSION_NAME_PATTERN } from "@cairn/contract/config";
import { readLaunchdPlist, recordedProgramArguments, serviceName, systemdCommandWords, type ServiceDefinition, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { isHerdrService, recordedSystemdHerdrRoot, type ServicePlan } from "./host-install-record.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { redactCommandText } from "./command-redaction.ts";
import { HERDR_RESTORE_UNAVAILABLE_CODE, type HerdrChangeCause, type HerdrResumeIssue, type InstallOutcome, type InstallRecord } from "./install-shared-types.ts";
import { herdrConsentCode, herdrConsentReason } from "./herdr-consent-text.ts";

const SESSION_OPTION = "--session";

export type HerdrConsentRefusal = Extract<InstallOutcome, { status: "refused" }> & Readonly<{ reasonCode: NonNullable<Extract<InstallOutcome, { status: "refused" }>["reasonCode"]> }>;

/** A legacy member service the install would remove, with the presence the planning inspection read. */
export type LegacyService = Readonly<{ name: string; present: boolean }>;

function restartsHerdr(plan: ServicePlan): boolean {
  return plan.operation === "replace" && isHerdrService(serviceName(plan.spec.target));
}

/** A stopped Herdr that an install starts brings its panes back as shells too. */
export function startsHerdr(plan: ServicePlan): boolean {
  return (plan.operation === "start" || plan.operation === "register") && isHerdrService(serviceName(plan.spec.target));
}

export function missingHerdrRestoreHandler(plans: readonly ServicePlan[], consent: boolean, hasHandler: boolean): Extract<InstallOutcome, { status: "refused" }> | undefined {
  if (hasHandler || !consent || !plans.some(restartsHerdr)) return;
  return { status: "refused", reasonCode: { code: HERDR_RESTORE_UNAVAILABLE_CODE, cause: "missing-restore-handler" },
    reason: "Herdr replacement requires a restore handler." };
}

export function withHerdrResume(outcome: InstallOutcome, issues: readonly HerdrResumeIssue[] | undefined): InstallOutcome {
  if (issues === undefined || issues.length === 0) return outcome;
  const byPane = new Map([...issues, ...(outcome.herdrResume ?? [])].map(issue => [issue.paneId, issue]));
  return { ...outcome, herdrResume: [...byPane.values()] };
}

export function herdrResumeLines(issues: readonly HerdrResumeIssue[] | undefined): string[] {
  return (issues ?? []).map(issue => {
    const reason = redactCommandText(issue.reason).replace(/\s+/gu, " ").trim().replace(/\.$/u, "");
    return `herdr-resume-${issue.status} (${issue.paneId}): ${issue.name}: ${reason}`;
  });
}

/** The agents the person has to resume by hand; a defaulted resume is already running. */
export function herdrManualResume(issues: readonly HerdrResumeIssue[] | undefined): string | undefined {
  // Setup can run several installs, so a pane counts once.
  const count = new Set((issues ?? []).filter(issue => issue.status === "unconfirmed").map(issue => issue.paneId)).size;
  if (count > 0) return count === 1 ? "1 agent needs a manual resume." : `${String(count)} agents need a manual resume.`;
  const rerun = new Set((issues ?? []).filter(issue => issue.status === "rerun").map(issue => issue.paneId)).size;
  if (rerun === 0) return;
  return `Run the same install again to bring ${rerun === 1 ? "1 agent" : `${String(rerun)} agents`} back.`;
}

/** The one refusal, shared by host and member, that a plan stopping or replacing Herdr gets without consent. */
function herdrConsentOutcome(cause: HerdrChangeCause, changedFields?: readonly string[]): HerdrConsentRefusal {
  return { status: "refused", reasonCode: herdrConsentCode(cause), reason: herdrConsentReason(cause, changedFields) };
}

/**
 * Refuses, before any write and whatever Herdr's liveness, a final plan that replaces Herdr or removes an old Herdr
 * service not confirmed absent. `--overwrite` and pending cleanup never stand in for consent.
 */
export function herdrConsentRefusal(plans: readonly ServicePlan[], legacy: readonly LegacyService[], consent: boolean): HerdrConsentRefusal | undefined {
  if (consent) return undefined;
  const restart = plans.find(restartsHerdr);
  if (restart?.herdrCause === undefined && restart !== undefined) throw new Error(`Herdr replace for ${serviceName(restart.spec.target)} was planned without a cause`);
  if (restart?.herdrCause !== undefined) return herdrConsentOutcome(restart.herdrCause, restart.herdrChangedFields);
  return legacy.some((service) => service.present && isHerdrService(service.name)) ? herdrConsentOutcome("legacy-removal") : undefined;
}

/** Thrown when a recheck right before a supervisor call finds no consent; it carries the refusal the install returns. */
export class HerdrConsentRequired extends Error {
  public readonly outcome: HerdrConsentRefusal;
  public constructor(outcome: HerdrConsentRefusal) {
    super(outcome.reason);
    this.name = "HerdrConsentRequired";
    this.outcome = outcome;
  }
}

/** The recheck before each mutating supervisor call on Herdr. */
export function requireHerdrConsent(plan: ServicePlan, consent: boolean): void {
  const refusal = herdrConsentRefusal([plan], [], consent);
  if (refusal !== undefined) throw new HerdrConsentRequired(refusal);
}

/**
 * " with --restart-herdr" when the rerun would replace Herdr (a Herdr replacement planned by this run has not finished,
 * or a sibling's task-host rename-aside marked Herdr); otherwise empty. A failed start retries as a start and needs no flag.
 */
export function herdrRerunHint(plans: readonly ServicePlan[], { pendingRestarts, taskHostRestarts }: Pick<InstallRecord, "pendingRestarts" | "taskHostRestarts">): string {
  return plans.some((plan) => {
    const name = serviceName(plan.spec.target);
    return isHerdrService(name) && pendingRestarts.includes(name) && (plan.operation === "replace" || taskHostRestarts?.includes(name) === true);
  }) ? " with --restart-herdr" : "";
}

export function herdrRestartCheck(manager: ServiceManager, consent: boolean, prepare?: (running: boolean, beforeStop: boolean) => Promise<string | undefined>) {
  return async (plans: readonly ServicePlan[], beforeStop = false): Promise<string | undefined> => {
    const restart = plans.find(restartsHerdr);
    if (restart === undefined) return;
    if (beforeStop) {
      const refusal = herdrConsentRefusal([restart], [], consent);
      if (refusal !== undefined) return refusal.reason;
    }
    const kind = restart.spec.target.kind;
    let checkout: string | undefined;
    const refusal = (message: string) => checkout === undefined ? message : `${message} Herdr root ${redactCommandText(checkout)}.`;
    try {
      const service = await manager.inspect(restart.spec.target);
      if (service.status === "unreadable") throw new Error("Herdr service unreadable");
      const running = service.status === "present" && (service.running || service.jobHoldsProcesses === true);
      if (running) {
        if (kind === "systemd-user") checkout = recordedSystemdHerdrRoot(service.definitions);
        if (herdrSession(service.definitions, kind) !== herdrSession(restart.definitions, kind)
          || configHomeDefinition(service.definitions, kind) !== configHomeDefinition(restart.definitions, kind)) {
          return refusal("Herdr session or config home would change. Stop Herdr and retry.");
        }
      }
      const problem = await prepare?.(running, beforeStop);
      return problem === undefined ? undefined : refusal(problem);
    } catch {
      return refusal("Cannot verify the running Herdr session. Stop Herdr and retry.");
    }
  };
}

// Managed definitions quote these environment values deterministically.
function configHomeField(kind: ServiceTarget["kind"]): RegExp {
  switch (kind) {
    case "launchd": return /<key>(HOME|XDG_CONFIG_HOME)<\/key><string>([^<]*)<\/string>/gu;
    case "systemd-user": return /^Environment="(HOME|XDG_CONFIG_HOME)=(.*)"$/gmu;
    case "windows-task": return /^\$env:(HOME|XDG_CONFIG_HOME) = '([^\r\n]*)'$/gmu;
  }
}

function configHomeMatches(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): RegExpMatchArray[] {
  const field = configHomeField(kind);
  return definitions.flatMap((definition) => Array.from(definition.text.matchAll(field)));
}

function configHomeDefinition(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): string {
  const values = kind === "launchd" ? definitions.flatMap((definition) => plistConfigHome(definition.text))
    : configHomeMatches(definitions, kind).map((match) => match[0]);
  if (values.length === 0) throw new Error("Herdr config home unreadable");
  return JSON.stringify(values.sort());
}

function plistConfigHome(text: string): string[] {
  const environment = readLaunchdPlist(text)?.get("EnvironmentVariables");
  if (environment?.kind !== "dict") return [];
  return ["HOME", "XDG_CONFIG_HOME"].flatMap((key) => {
    const value = environment.entries.get(key);
    return value?.kind === "string" ? [`${key}=${value.value}`] : [];
  });
}

/** The Herdr folder selected by a definition's HOME and XDG_CONFIG_HOME, resolved as the install config resolves it; undefined when unreadable or repeated. */
export function herdrDirectoryOfDefinition(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): string | undefined {
  const values = new Map<string, string[]>();
  for (const [, key, value] of configHomeMatches(definitions, kind)) values.set(key!, [...values.get(key!) ?? [], value!]);
  if ([...values.values()].some((found) => found.length !== 1)) return undefined;
  const home = values.get("HOME")?.[0];
  const configHome = values.get("XDG_CONFIG_HOME")?.[0] ?? (home === undefined ? undefined : posix.join(home, ".config"));
  if (configHome === undefined || !posix.isAbsolute(configHome) || [...values.values()].some(([value]) => !plainValue(kind, value!))) return undefined;
  return posix.join(configHome, "herdr");
}

// The text holds each value as its writer escaped it, and a dot segment resolves through links at use; either could name another folder.
function plainValue(kind: ServiceTarget["kind"], value: string): boolean {
  if (value.split("/").some((segment) => segment === "." || segment === "..")) return false;
  if (kind === "launchd") return !value.includes("&");
  if (kind === "systemd-user") return !/[\\%]/u.test(value);
  return !value.includes("'");
}

/** The session a definition-derived cleanup may name: herdr's default session or one valid named session; undefined for any other selection. */
export function cleanupHerdrSession(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): { name: string | undefined } | undefined {
  try {
    const words = definitionWords(definitions, kind);
    if (words.some((word) => word.startsWith(`${SESSION_OPTION}=`))) return undefined;
    const name = sessionOfWords(words);
    return name === undefined || (HERDR_SESSION_NAME_PATTERN.test(name) && name !== HERDR_DEFAULT_SESSION_LABEL) ? { name } : undefined;
  } catch { return undefined; }
}

function definitionWords(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): readonly string[] {
  const words = kind === "systemd-user" ? systemdCommandWords(definitions) : recordedProgramArguments(definitions, kind);
  if (words === undefined) throw new Error("Herdr definition unreadable");
  return words;
}

/** The `--session` a Herdr definition runs; undefined is herdr's default session. Throws when the definition is unreadable or ambiguous. */
function herdrSession(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): string | undefined {
  return sessionOfWords(definitionWords(definitions, kind));
}

function sessionOfWords(words: readonly string[]): string | undefined {
  const at = words.indexOf(SESSION_OPTION);
  if (at !== words.lastIndexOf(SESSION_OPTION) || (at >= 0 && words[at + 1] === undefined)) throw new Error("Herdr session unreadable");
  return at < 0 ? undefined : words[at + 1];
}

export async function checkPlannedHerdrRestart(context: ProgressContext & { clock?: AdmissionClock | undefined }, plans: readonly ServicePlan[], check: ReturnType<typeof herdrRestartCheck>): Promise<string | undefined> {
  if (!plans.some(restartsHerdr)) return;
  return installWait({ ...context, elapsed: true }, "checking Herdr session", context.clock ?? admissionClock,
    () => check(plans), (result) => result === undefined);
}

export function serviceRestartProgress(context: ProgressContext, plan: ServicePlan, check: ReturnType<typeof herdrRestartCheck>) {
  const beforeStop = restartsHerdr(plan) ? () => check([plan], true) : undefined;
  const phasesOnly = { phases: context.phases };
  const outer = beforeStop !== undefined ? { ...context, elapsed: true } : context.progress?.isTerminal ? context : phasesOnly;
  const inner = beforeStop !== undefined || context.progress?.isTerminal ? phasesOnly : context;
  return { beforeStop, outer, inner };
}
