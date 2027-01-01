/** The operator's press: to GitHub for one approval, back to the host, and the record of what happened. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GITHUB_WEB_ORIGIN, GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, type StoredWorkflowChange } from "@cairn/contract";
import {
  WORKFLOW_CHANGES_PAGE_PATH, type WorkflowChangePressRequest, type WorkflowChangePressResponse, type WorkflowChangeRemovedResponse, type WorkflowPress,
  type WorkflowSending, type WorkflowUnproven,
} from "@cairn/contract/workflow-change-view";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { GitHubAppDependencies } from "./github-app.ts";
import { roleFaultAskId } from "./host-ask-id.ts";
import { handBackWorkflowAccess, sendWorkflowChange, type WorkflowSendInput, type WorkflowSendResult } from "./workflow-change-send.ts";
import type { LookUpWorkflowChange } from "./workflow-change-view.ts";
import { isUnproven, readPresses, savePress, type PressRecord } from "./workflow-press-store.ts";

const APPROVAL_LIFETIME_MS = 10 * 60_000;
/** For everything one press asks of GitHub, except handing the right back. */
export const WORKFLOW_PRESS_LIMIT_MS = 90_000;
const SETTINGS_URL = `${GITHUB_WEB_ORIGIN}/settings/apps/authorizations`;

const NOT_SET_UP = "Sending isn't set up.";
const RUNNING = "Another send is running.";
const UNPROVEN = "Handing back access isn't proven.";
const CHANGED = "The change differs from the one shown. Reload the page.";
const RELOAD = "Reload the page.";
const BY_HAND = "Remove the access at GitHub, then press I removed it.";
const TOO_LATE = "The approval came back too late.";
const WRONG_PRESS = "This approval doesn't match your current request. Start again.";
const USED_APPROVAL = "This approval was already used. Start again.";

type App = WorkflowSendInput["app"];
export type Account = Readonly<{ id: number; login: string }>;
type Pending = {
  pressId: string; by: string; verifier: string; app: App; callback: string; expiresAt: number; cancel: () => void;
  localOwnerId: string | undefined;
};
export type WorkflowApprovalPage = Readonly<{ origin: string; ownerId: string }>;

export type WorkflowPressOptions = Readonly<{
  /** Undefined where this machine keeps no workflow changes. */
  database: () => DatabaseSync | undefined;
  changes: Readonly<{ read(id: string, version: number): StoredWorkflowChange | undefined; markSent(id: string, version: number): void }>;
  lookUp: LookUpWorkflowChange;
  /** The workflow app saved for this owner. */
  app: (owner: string) => Promise<App | undefined>;
  /** Who the operator is at GitHub, by their saved key for this owner, or why that is not known. */
  account: (owner: string) => Promise<Account | string>;
  origin: string | undefined;
  asks: Readonly<{ post(id: string, title: string, body: string): string | undefined; withdraw(id: string): void }>;
  diagnostics: (message: unknown) => void;
  dependencies?: GitHubAppDependencies;
  /** The host's own zone unless a test names one. */
  timeZone?: string;
  timer?: FenceReadinessTimer;
}>;

const nativeDependencies: GitHubAppDependencies = {
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
  deadline: (milliseconds) => AbortSignal.timeout(milliseconds),
  diagnostics: (message) => process.stderr.write(`${message}\n`),
};

const ownerOf = (repository: string) => repository.split("/")[0]!;
const askIdOf = (press: PressRecord) => roleFaultAskId(["workflow-press", press.id]);
const notSent = (reason: string): WorkflowSendResult => ({ outcome: "not-sent", reason, commit: null, handedBack: true });
/** No right was asked for. A hand-back that deleted nothing proves nothing. */
const gaveUp = ({ kind }: PressRecord, reason: string): WorkflowSendResult => ({ ...notSent(reason), handedBack: kind === "send" });
const WAS_SENT = { sent: "The change was sent.", "not-sent": "The change was not sent.", unknown: "Not known whether the change was sent." } as const;

const nativeTimer: FenceReadinessTimer = (callback, milliseconds) => {
  const handle = setTimeout(callback, milliseconds).unref();
  return () => clearTimeout(handle);
};

function noticeTitle({ outcome, handedBack }: WorkflowSendResult): string {
  if (!handedBack) return "Check GitHub: access may still be open";
  if (outcome === "sent") return "Workflow change sent to GitHub";
  return outcome === "not-sent" ? "Workflow change not sent" : "Check GitHub: the workflow change may have been sent";
}

/** The sender's own limits stay; the press's limit is added to all but the deletion. */
function limited(dependencies: GitHubAppDependencies): GitHubAppDependencies {
  const press = dependencies.deadline(WORKFLOW_PRESS_LIMIT_MS);
  return {
    ...dependencies,
    fetch: (input, init) => dependencies.fetch(input,
      init?.method === "DELETE" || !init?.signal ? init : { ...init, signal: AbortSignal.any([init.signal, press]) }),
  };
}

export class WorkflowPresses {
  private readonly options: WorkflowPressOptions;
  private readonly dependencies: GitHubAppDependencies;
  /** By state. Memory only, so no verifier outlives the process. */
  private readonly pending = new Map<string, Pending>();
  /** Where each state's return ends, also once its entry is gone. */
  private readonly pages = new Map<string, string>();
  /** Keep only code hashes for the length of an approval. */
  private readonly usedCodes = new Map<string, number>();
  private running: Promise<void> = Promise.resolve();

  public constructor(options: WorkflowPressOptions) {
    this.options = options;
    this.dependencies = options.dependencies ?? nativeDependencies;
  }

  /** Run once at start: a press the last process left open has no one to finish it. */
  public recover(): void {
    for (const press of this.presses()) {
      if (press.state === "begun") this.save({ ...press, state: "done", result: gaveUp(press, "The host restarted."), noticed: true });
      if (press.state === "running") {
        this.save({ ...press, state: "done", result: { outcome: "unknown", reason: "The host restarted.", commit: null, handedBack: false } });
      }
    }
    for (const press of this.presses()) this.notice(press);
  }

  /** The press that is running now, finished or not. */
  public settled(): Promise<void> {
    return this.running;
  }

  public async sending(repository: string, local?: WorkflowApprovalPage): Promise<WorkflowSending> {
    const presses = this.presses();
    if (presses.some(press => press.state === "running")) return { state: "running" };
    const unproven = this.unproven();
    if (unproven !== undefined) return { state: "unproven", ...unproven };
    return { state: await this.app(repository, local) === undefined ? "not-set-up" : "ready" };
  }

  public lastPress(changeId: string): WorkflowPress | null {
    const press = this.presses().findLast(one => one.kind === "send" && one.changeId === changeId && one.state === "done");
    if (press?.result === undefined) return null;
    const { outcome, reason, commit, handedBack } = press.result;
    return { outcome, reason, commit, handedBack, ...(press.clearedAt === undefined ? {} : { cleared: true }) };
  }

  /** The oldest access that may still be open. */
  public unproven(): WorkflowUnproven | undefined {
    const presses = this.presses();
    const left = presses.find(isUnproven);
    if (left === undefined) return undefined;
    const problem = presses.findLast(one => one.targetId === left.id && one.state === "done")?.result?.reason;
    return { pressId: left.id, settingsUrl: SETTINGS_URL, ...(problem ? { problem } : {}) };
  }

  /** Undefined once the sign-in or confirmation is no longer valid. */
  public async begin({ id, version, digest }: WorkflowChangePressRequest, by: string, live: () => boolean, local?: WorkflowApprovalPage): Promise<WorkflowChangePressResponse | undefined> {
    if (!live()) return undefined;
    const change = this.options.changes.read(id, version);
    if (change === undefined) return { outcome: "refused", reason: CHANGED };
    const settle = await this.options.lookUp(change);
    const app = await this.app(change.repository, local);
    const account = app === undefined ? NOT_SET_UP : await this.options.account(ownerOf(change.repository));
    if (!live()) return undefined;
    const answer = settle();
    const blocked = this.blocked();
    if (blocked !== undefined) return { outcome: "refused", reason: blocked };
    if (this.options.changes.read(id, version) === undefined || answer.outcome !== "view" || answer.view.digest !== digest) {
      return { outcome: "refused", reason: CHANGED };
    }
    if (app === undefined || typeof account === "string") return { outcome: "refused", reason: typeof account === "string" ? account : NOT_SET_UP };
    const { repository, branch, ticket, reason, ownerName } = change;
    const subject = { kind: "send", changeId: id, version, digest, repository, branch, ticket, reason, handedInBy: ownerName } as const;
    return this.open({ ...subject, accountId: account.id, login: account.login }, by, app, local);
  }

  /** A run that sends nothing and takes back only what an earlier press may have left. */
  public async handBack(pressId: string, by: string, live: () => boolean, local?: WorkflowApprovalPage): Promise<WorkflowChangePressResponse | undefined> {
    const named = this.presses().find(one => one.id === pressId && isUnproven(one));
    const app = named === undefined ? undefined : await this.app(named.repository, local);
    if (!live()) return undefined;
    const left = this.presses().find(one => one.id === pressId && isUnproven(one));
    if (left === undefined) return { outcome: "refused", reason: RELOAD };
    if (this.presses().some(press => press.state === "running")) return { outcome: "refused", reason: RUNNING };
    // Only the app that got the right can delete it, and only for the account that was expected.
    if (app === undefined || app.clientId !== left.clientId || left.result?.otherAccount === true) return { outcome: "refused", reason: BY_HAND };
    const { changeId, version, digest, repository, branch, accountId, login } = left;
    return this.open({ kind: "hand-back", targetId: left.id, changeId, version, digest, repository, branch, accountId, login }, by, app, local);
  }

  /** The operator's word that they removed one press's access at GitHub. */
  public remove(pressId: string, by: string): WorkflowChangeRemovedResponse {
    const left = this.presses().filter(one => one.id === pressId && isUnproven(one));
    if (left.length === 0) return { outcome: "refused", reason: RELOAD };
    this.clear(left, by);
    return { outcome: "removed" };
  }

  /** The return from GitHub. Answers with the page to show; the host finishes without the browser. */
  public returned(query: URLSearchParams, by: string | undefined): string {
    const state = query.get("state") ?? "";
    const page = this.pages.get(state) ?? WORKFLOW_CHANGES_PAGE_PATH;
    this.claim(state, query.get("code"), by);
    return page;
  }

  public returnedLocally(state: string, code: string | null, by: string, local: WorkflowApprovalPage): { changeId: string } | { error: string } {
    const now = this.dependencies.now();
    for (const [hash, until] of this.usedCodes) if (until <= now) this.usedCodes.delete(hash);
    const hash = code === null ? undefined : createHash("sha256").update(code).digest("base64url");
    if (hash !== undefined && this.usedCodes.has(hash)) return { error: USED_APPROVAL };
    const press = this.claim(state, code, by, local);
    if (press === undefined) return { error: WRONG_PRESS };
    if (hash !== undefined) this.usedCodes.set(hash, now + APPROVAL_LIFETIME_MS);
    return { changeId: press.changeId };
  }

  private claim(state: string, code: string | null, by: string | undefined, local?: WorkflowApprovalPage): PressRecord | undefined {
    const pending = this.pending.get(state);
    if (pending === undefined || by !== pending.by || pending.localOwnerId !== local?.ownerId
      || (local !== undefined && pending.callback !== this.callback(local))) return undefined;
    if (pending.expiresAt <= this.dependencies.now()) {
      this.drop(state, TOO_LATE);
      return undefined;
    }
    const press = this.presses().find(one => one.id === pending.pressId);
    if (press === undefined || this.presses().some(one => one.state === "running")) return undefined;
    const claimed: PressRecord = { ...press, state: "running" };
    this.save(claimed);
    pending.cancel();
    this.pending.delete(state);
    this.running = this.run(claimed, pending, code)
      // The record stays "running", which the next start reads as not known.
      .catch((error: unknown) => this.options.diagnostics(new Error("Workflow change press not recorded", { cause: error })));
    return claimed;
  }

  /** Forgets an approval that can't come back any more, and ends its press. One replaced by a newer one asks nothing. */
  private drop(state: string, reason: string, noticed = false): void {
    const pending = this.pending.get(state);
    if (pending === undefined) return;
    pending.cancel();
    this.pending.delete(state);
    const press = this.presses().find(one => one.id === pending.pressId);
    if (press?.state !== "begun") return;
    const done: PressRecord = { ...press, state: "done", result: gaveUp(press, reason), noticed };
    this.save(done);
    this.notice(done);
  }

  private presses(): PressRecord[] {
    const db = this.options.database();
    return db === undefined ? [] : readPresses(db);
  }

  private save(press: PressRecord): void {
    const db = this.options.database();
    if (db === undefined) throw new Error("Workflow changes unavailable");
    savePress(db, press);
  }

  private blocked(): string | undefined {
    const presses = this.presses();
    if (presses.some(press => press.state === "running")) return RUNNING;
    return presses.some(isUnproven) ? UNPROVEN : undefined;
  }

  /** The app, where this host can send at all. */
  private async app(repository: string, local?: WorkflowApprovalPage): Promise<App | undefined> {
    return (this.options.origin ?? local?.origin) === undefined || this.options.database() === undefined
      ? undefined : this.options.app(ownerOf(repository));
  }

  private open(subject: Omit<PressRecord, "id" | "by" | "clientId" | "startedAt" | "state" | "noticed">, by: string,
    app: App, local?: WorkflowApprovalPage): WorkflowChangePressResponse {
    const now = this.dependencies.now();
    const id = randomUUID();
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    // Only the newest approval can come back.
    for (const other of [...this.pending.keys()]) this.drop(other, "A newer press replaced it.", true);
    this.save({ ...subject, id, by, clientId: app.clientId, startedAt: new Date(now).toISOString(), state: "begun", noticed: false });
    const cancel = (this.options.timer ?? nativeTimer)(() => this.drop(state, TOO_LATE), APPROVAL_LIFETIME_MS);
    if (local === undefined) this.pages.set(state, `${WORKFLOW_CHANGES_PAGE_PATH}/${subject.changeId}`);
    const callback = this.callback(local);
    this.pending.set(state, { pressId: id, by, verifier, app, callback, localOwnerId: local?.ownerId, expiresAt: now + APPROVAL_LIFETIME_MS, cancel });
    const url = new URL("/login/oauth/authorize", GITHUB_WEB_ORIGIN);
    url.search = new URLSearchParams({
      client_id: app.clientId, login: subject.login, redirect_uri: callback, state, allow_signup: "false",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    return { outcome: "github", url: url.href };
  }

  private callback(local?: WorkflowApprovalPage): string {
    return `${(this.options.origin ?? local?.origin)!}${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}`;
  }

  private async run(press: PressRecord, pending: Pending, code: string | null): Promise<void> {
    let result: WorkflowSendResult;
    try {
      result = code === null ? gaveUp(press, "GitHub gave no approval.") : await this.atGitHub(press, pending, code);
    } catch (error) {
      // Only the reads before the exchange can throw; the sender never does.
      this.options.diagnostics(`Workflow change press failed: ${error instanceof Error ? error.name : "unknown"}`);
      result = gaveUp(press, "GitHub could not be read.");
    }
    const done: PressRecord = { ...press, state: "done", endedAt: new Date(this.dependencies.now()).toISOString(), result };
    this.save(done);
    if (result.outcome === "sent") this.options.changes.markSent(press.changeId, press.version);
    if (press.kind === "hand-back" && result.handedBack) {
      // The deletion reaches one app's grant of one account, and no further.
      this.clear(this.presses().filter(one => isUnproven(one) && one.clientId === press.clientId && one.accountId === press.accountId
        && one.result?.otherAccount !== true), press.by);
    }
    this.notice(done);
  }

  private async atGitHub(press: PressRecord, { app, verifier, callback }: Pending, code: string): Promise<WorkflowSendResult> {
    const granted = { code, codeVerifier: verifier, callback, app, accountId: press.accountId };
    if (press.kind === "hand-back") {
      return { outcome: "not-sent", commit: null, ...await handBackWorkflowAccess(granted, limited(this.dependencies)) };
    }
    const change = this.options.changes.read(press.changeId, press.version);
    const answer = change === undefined ? undefined : (await this.options.lookUp(change))();
    if (change === undefined || answer?.outcome !== "view" || answer.view.digest !== press.digest || answer.view.repositoryNumber === null) {
      return notSent(CHANGED);
    }
    const { repository, branch, head, files } = change;
    return sendWorkflowChange({
      ...granted, repository, branch, head, files, repositoryNumber: answer.view.repositoryNumber, commitMessage: answer.view.commitMessage,
    }, limited(this.dependencies));
  }

  private clear(presses: readonly PressRecord[], by: string): void {
    const clearedAt = new Date(this.dependencies.now()).toISOString();
    for (const press of presses) {
      this.save({ ...press, clearedBy: by, clearedAt });
      this.options.asks.withdraw(askIdOf(press));
    }
  }

  /** One ask for each send, saved after its result, so a failed post is made at the next start. */
  private notice(press: PressRecord): void {
    if (press.kind !== "send" || press.state !== "done" || press.noticed || press.result === undefined) return;
    const when = new Date(press.startedAt).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short", timeZone: this.options.timeZone });
    const { handedBack, outcome } = press.result;
    // The list page keeps the clearing buttons when the change is gone.
    const link = this.options.origin === undefined ? ""
      : ` ${this.options.origin}${WORKFLOW_CHANGES_PAGE_PATH}${handedBack ? `/${press.changeId}` : ""}`;
    const open = handedBack ? "" : ` ${WAS_SENT[outcome]} Access may still be open.`;
    const refusal = this.options.asks.post(askIdOf(press), noticeTitle(press.result),
      `${press.by} pressed Send to GitHub on ${when} for ${press.repository}, branch ${press.branch}.${open}${link}`);
    if (refusal === undefined) this.save({ ...press, noticed: true });
    else this.options.diagnostics(new Error(`Workflow change ask not posted: ${refusal}`));
  }
}
