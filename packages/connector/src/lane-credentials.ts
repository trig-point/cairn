import { delimiter, isAbsolute } from "node:path";
import type { PaneCodexContext } from "./env-probe-frame.ts";
import type { LaunchRoute } from "@cairn/contract";
import { LANE_LOGIN_TTL_MS, type LaneCredential, type LaneCredentials } from "@cairn/contract/fleet";
import type { AgentSignIn } from "./agent-sign-in.ts";

type LaneKind = "claude" | "codex";
type Context = { reading: Omit<LaneCredential, "login">; binding?: string };
type Sample = { state: AgentSignIn; source: NonNullable<LaneCredential["login"]>["source"]; startedAt: number };
type Entry = { binding: string | undefined; sample?: Sample; newestRead: number; reading?: Sample["source"] | undefined };

const REFRESH_MS = 30_000;
const KINDS = ["claude", "codex"] as const;

export class LaneCredentialReadings {
  private link: object | undefined;
  private generation: number | undefined;
  private readonly entries = new Map<LaneKind, Entry>();
  private readonly pending = new Set<LaneKind>();
  private readonly lastProbe = new Map<LaneKind, number>();
  private nextRead = 0;

  private readonly context: (kind: LaneKind) => Context | undefined;
  private readonly readLogin: (kind: LaneKind) => Promise<AgentSignIn>;
  private readonly now: () => number;

  public constructor(context: (kind: LaneKind) => Context | undefined, readLogin: (kind: LaneKind) => Promise<AgentSignIn>,
    now: () => number = () => performance.now()) {
    this.context = context;
    this.readLogin = readLogin;
    this.now = now;
  }

  public bind(link: object | undefined, generation: number | undefined): void {
    if (this.link === link && this.generation === generation) return;
    this.link = link;
    this.generation = generation;
    this.entries.clear();
  }

  public observeLaunch(kind: LaneKind): ((state: AgentSignIn) => void) | undefined {
    if (this.link === undefined || this.generation === undefined) return undefined;
    const current = this.context(kind);
    const entry = this.entryFor(kind, current?.binding);
    return current?.binding === undefined ? undefined : this.begin(kind, entry, "launch-preflight");
  }

  public sample(): LaneCredentials | undefined {
    if (this.link === undefined) return undefined;
    const report: LaneCredentials = {};
    for (const kind of KINDS) {
      const current = this.context(kind);
      const entry = this.entryFor(kind, current?.binding);
      if (current === undefined) continue;
      const ageMs = entry.sample === undefined ? Infinity : Math.max(0, Math.floor(this.now() - entry.sample.startedAt));
      report[kind] = entry.sample !== undefined && ageMs < LANE_LOGIN_TTL_MS
        ? { ...current.reading, login: { state: entry.sample.state, source: entry.sample.source, ageMs } }
        : current.reading;
      if (this.generation !== undefined && current.binding !== undefined && ageMs >= REFRESH_MS) this.refresh(kind, entry);
    }
    return report;
  }

  private entryFor(kind: LaneKind, binding: string | undefined): Entry {
    const prior = this.entries.get(kind);
    if (prior !== undefined && prior.binding === binding) return prior;
    const next = { binding, newestRead: 0 };
    this.entries.set(kind, next);
    return next;
  }

  private begin(kind: LaneKind, entry: Entry, source: Sample["source"]): (state: AgentSignIn) => void {
    const startedAt = this.now();
    const read = ++this.nextRead;
    entry.newestRead = read;
    entry.reading = source;
    return state => {
      if (this.entries.get(kind) !== entry || entry.newestRead !== read) return;
      entry.reading = undefined;
      if (this.context(kind)?.binding === entry.binding) entry.sample = { state, source, startedAt };
    };
  }

  private refresh(kind: LaneKind, entry: Entry): void {
    const now = this.now();
    if (entry.reading === "launch-preflight" || this.pending.has(kind) || now - (this.lastProbe.get(kind) ?? -Infinity) < REFRESH_MS) return;
    this.lastProbe.set(kind, now);
    this.pending.add(kind);
    const finish = this.begin(kind, entry, "local-status");
    void Promise.resolve().then(async () => {
      if (this.entries.get(kind) !== entry || entry.reading !== "local-status" || this.context(kind)?.binding !== entry.binding) return;
      finish(await this.readLogin(kind).catch(() => "unknown"));
    }).finally(() => this.pending.delete(kind));
  }
}

export function laneAuthMode(
  route: LaunchRoute | undefined,
  gateway: boolean,
  ownSignIn: boolean,
  paneKey: "present" | "absent" | "could-not-check",
): LaneCredential["authMode"] {
  if (route?.route === "configured") return gateway ? "gateway" : "configured-route";
  if (route?.route !== "none") return "unknown";
  if (paneKey === "present") return "pane-key";
  return ownSignIn && paneKey === "absent" ? "own-login" : "unknown";
}

export function laneLoginContextMatches(
  kind: LaneKind,
  pane: PaneCodexContext | undefined,
  environment: NodeJS.ProcessEnv,
  serviceHome: string,
  serviceExecutable: string | undefined,
): boolean {
  if (pane === undefined || pane.home !== environment.HOME || pane.path !== environment.PATH
    || pane.shell !== environment.SHELL || !pane.path.split(delimiter).every(isAbsolute)) return false;
  return kind === "codex" ? pane.executable === serviceExecutable && pane.codexHome === serviceHome && pane.codexKeyAbsent === true
    && !environment.OPENAI_API_KEY && !environment.CODEX_API_KEY
    : serviceExecutable !== undefined && pane.claudeExecutable === serviceExecutable
      && pane.claudeHome === serviceHome && pane.claudeTokenAbsent === true
      && !environment.ANTHROPIC_AUTH_TOKEN && !environment.ANTHROPIC_API_KEY && !environment.CLAUDE_CODE_OAUTH_TOKEN;
}
