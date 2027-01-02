import { museInFront } from "./muse-sessions.ts";
import { museRefusalVerdict } from "./muse-restart.ts";
import { geminiRefusalVerdict } from "./gemini-restart.ts";
import { chosenSwitchModel, AGENT_SWITCH_REFUSALS, GATEWAY_ROUTE_LABEL, GEMINI_GATEWAY_ROUTE_LABEL } from "@cairn/contract/fleet";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import type { CodexSpeed } from "@cairn/contract";
import type { ListedPane } from "@cairn/herdr-client";

import { holdsHarnessRestart, isPermissionSwitch, shownSwitch, without, type AgentIdentityRecord, type ProcessIdentity, type SavedSwitch, type SwitchedLaunch } from "./agent-identities.ts";
import { listedTuple } from "./agent-identity-binder.ts";
import type { PromptState } from "./shell-prompt.ts";
import type { SettingsBypass } from "./claude-settings-launch.ts";
import { geminiPair, sameGeminiPair } from "./gemini-session-launch.ts";
import { renameUnnamed } from "./gemini-session-sync.ts";
import { agentProcessId, claudeArgvBypass, codexProcessPermissionMode, geminiArgvBypass, geminiLaunch, harnessArgv, harnessCwd, type CodexModeRecord } from "./launch-readback.ts";
import { LOCAL_RESUME_BUDGET_MS, LocalResumeRefusal, type LocalResume } from "./local-resume.ts";

/** A switch to default says so. A restart for the role names what ran, and nothing where that was unread. */
function namedMode(kind: string, saved: SavedSwitch): Pick<LocalResume, "sayDefaultMode" | "keptMode"> {
  if (saved.permissionMode !== "default") return {};
  if (kind === "codex") return isPermissionSwitch(saved) ? { sayDefaultMode: true } : {};
  if (kind !== "claude") return {};
  if (saved.forRole !== true || saved.keptMode === "default") return { sayDefaultMode: true };
  return saved.keptMode === undefined ? {} : { keptMode: saved.keptMode };
}

function modelResume(launch: SavedSwitch["launch"]): Pick<LocalResume, "launch" | "returningModel"> {
  return launch === undefined ? {} : {
    launch: chosenSwitchModel(launch), ...(launch.next === "from" ? { returningModel: true } : {}),
  };
}

export type RestartLists = Readonly<{ generation: number; panes: readonly ListedPane[]; agents: readonly RawAgentSnapshot[] }>;

export type SwitchStartOptions = Readonly<{
  update(switchId: string, change: (saved: SavedSwitch) => SavedSwitch | undefined): Promise<void>;
  /** Removes the switch and records the new mode, in one write. */
  complete(switchId: string, launched: SwitchedLaunch): Promise<void>;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  prepareGeminiSwitch?(snapshot: RawAgentSnapshot, info: unknown, birth: ProcessIdentity, switchId: string): Promise<(() => void) | undefined>;
  /** The switch as the store holds it now. */
  read(switchId: string): Promise<SavedSwitch | undefined>;
  /** One pane as Herdr holds it now; undefined where it has none. */
  readPane(paneId: string): Promise<ListedPane | undefined>;
  listedAgent(paneId: string): Promise<Readonly<{ name?: string; sessionId?: string }> | undefined>;
  rename(paneId: string, name: string): Promise<void>;
  /** Whether the shell of this pane reading stands at its prompt. */
  shellPrompt(processInfo: unknown): Promise<PromptState>;
  /** The mode the session recorded since this process started; Claude records none before its first prompt. */
  readMode(sessionId: string, processStartedAt: number): Promise<string | undefined>;
  /** The newest permission record of a Codex session, or none/unread. */
  readCodexMode(sessionId: string): Promise<CodexModeRecord | undefined>;
  readCodexSpeed?(sessionId: string, sinceMs: number): Promise<CodexSpeed | undefined>;
  readMuseMode?(sessionId: string, sinceMs: number): Promise<string | undefined>;
  /** Whether the settings these arguments and this folder give Claude start it in bypass. */
  settingsBypass(argv: readonly string[], cwd: string): Promise<SettingsBypass>;
}>;

/** What the sweep does for a switch with the checks and limits it has for any start. */
export type SwitchSweep = Readonly<{
  switches: SwitchStartOptions;
  now(): number;
  ready(): boolean;
  gatewaysMoving?: (() => boolean) | undefined;
  /** The pane that holds the switch's terminal, and whether the restore gate has to pass for it. */
  home(record: AgentIdentityRecord, saved: SavedSwitch, lists: RestartLists): Readonly<{ pane: ListedPane; restored: boolean }> | undefined;
  restoreOff(generation: number): Promise<boolean>;
  processInfo(paneId: string): Promise<unknown>;
  /** Whether the pane holds the conversation, including the proven foreground PID for Muse. */
  holds(record: AgentIdentityRecord, paneId: string): Promise<boolean | number | undefined>;
  runningElsewhere(record: AgentIdentityRecord): Promise<boolean | "another agy" | undefined>;
  /** Why the sweep would not start it: "waiting" passes by itself. */
  refusal(record: AgentIdentityRecord, records: readonly AgentIdentityRecord[], pane: ListedPane, lists: RestartLists, saved: SavedSwitch):
    Promise<Readonly<{ reason: string }> | Readonly<{ folder: string }>>;
  shellState(paneId: string): Promise<"empty" | "not empty" | "not proved empty">;
  platform: NodeJS.Platform;
  procRoot?: string | undefined;
  /** True while as many starts are under way as may be. */
  full(): boolean;
  /** False where no start may begin now. */
  launch(cairnAgentId: string, work: () => Promise<void>): Promise<boolean>;
  resume(target: LocalResume): Promise<unknown>;
  current(epoch: number): boolean;
  refusalWords(error: LocalResumeRefusal): string;
  passes(error: LocalResumeRefusal): boolean;
  log(message: string, error?: unknown): void;
}>;

export const REFUSALS_BEFORE_STOPPING = 5;
const FIRST_PAUSE_MS = 2_000;
const BUSY = "Pane busy";
const UNPROVED = "Prompt not proved";
/** A reading that failed: asked again like busy, on a tap too, and shown as unproved once the time is out. */
const UNREAD = "Prompt not read";
const MUSE_LOCK_UNREADABLE = "lock unreadable";

type Look = Readonly<{ reason: NonNullable<SavedSwitch["reason"]>; detail?: string }>;
/** `since` is when the row began to say "starting"; `look` is what the last judging saw. */
type Progress = { moving?: true; busy?: true; until?: number; since?: number; failures?: number; look?: Look };

/** A look that could not go on. A started switch is only ever unconfirmed. */
function saw(saved: SavedSwitch, progress: Progress, look: Look): void {
  progress.look = saved.state === "starting" ? { reason: "start-unconfirmed" } : look;
}

/** Starts the agent of a saved switch again, once its checked process is gone. */
export class SwitchStarts {
  private readonly sweep: SwitchSweep;
  private readonly progress = new Map<string, Progress>();

  public constructor(sweep: SwitchSweep) {
    this.sweep = sweep;
  }

  /** A new connection judges afresh; the time a row has waited goes on. */
  public reset(): void {
    for (const [id, { since }] of this.progress) this.progress.set(id, since === undefined ? {} : { since });
  }

  public async pass(records: readonly AgentIdentityRecord[], lists: RestartLists, epoch: number): Promise<void> {
    for (const record of records) {
      const saved = record.switch;
      if (saved === undefined || saved.state === "closed" || saved.state === "switched" || holdsHarnessRestart(record, saved)) continue;
      if (saved.state === "waiting" && saved.goneAtMs === undefined) continue;
      // One switch's unreadable fact or failed write is its own.
      // The record may have moved to another conversation; a switch is only ever about its own.
      const own = { ...record, tuple: { ...record.tuple, value: saved.sessionId } };
      try { await this.judge(own, saved, records, lists, epoch); }
      catch (error: unknown) { this.sweep.log(`restart sweep: switch ${saved.id}: not judged`, error); }
      // The one end of every row that says "starting", whatever judging it saw or threw.
      const progress = this.progress.get(saved.id);
      if (progress !== undefined && !progress.busy && shownSwitch(saved).state === "starting") {
        try { await this.expire(saved, progress); }
        catch (error: unknown) { this.sweep.log(`restart sweep: switch ${saved.id}: not stopped`, error); }
      }
      if (!this.sweep.current(epoch)) return;
    }
  }

  /** The row says why nothing is started yet, and stops saying it once the other agy is gone. */
  private async sayElsewhere(saved: SavedSwitch, runs: boolean): Promise<void> {
    // A stopped row keeps why it stopped.
    if (saved.state !== "waiting" && saved.state !== "starting") return;
    const words = AGENT_SWITCH_REFUSALS.geminiElsewhere;
    if ((saved.detail === words) === runs) return;
    await this.sweep.switches.update(saved.id, (current) => runs ? { ...current, detail: words } : without(current, "detail"));
  }

  private async judge(record: AgentIdentityRecord, saved: SavedSwitch, records: readonly AgentIdentityRecord[], lists: RestartLists,
    epoch: number): Promise<void> {
    const progress = this.progress.get(saved.id) ?? {};
    this.progress.set(saved.id, progress);
    if (progress.busy) return;
    delete progress.look;
    delete progress.moving;
    const home = this.sweep.home(record, saved, lists);
    const live = await this.sweep.runningElsewhere(record);
    if (!this.sweep.current(epoch)) return;
    if (live === undefined) return saw(saved, progress, { reason: "start-refused", detail: "Sessions unread" });
    // With no pane to come back to, a wait would never end and could not be cancelled.
    if (live === "another agy" && home === undefined && saved.state !== "stopped") return await this.stop(saved, "no-home-pane");
    await this.sayElsewhere(saved, live === "another agy");
    if (live === "another agy") {
      // Waited for without a limit, as after a Herdr restart: it ends by itself or a person closes it.
      progress.moving = true;
      return saw(saved, progress, { reason: "start-refused", detail: AGENT_SWITCH_REFUSALS.geminiElsewhere });
    }
    if (live) return await this.found(record, saved, home?.pane, lists, progress);
    if (saved.state === "stopped") {
      // "mode-unread" says that it runs, which no longer holds once the process is gone.
      if (saved.reason === "mode-unread") await this.stop(saved, "start-unconfirmed");
      return;
    }
    const other = home === undefined ? undefined : otherInPane(home.pane, lists.agents, saved.sessionId, record.agentKind === "muse");
    if (other === "conversation-changed") return await this.stop(saved, other);
    // A start may still be on its way, so nothing is typed again.
    if (saved.state === "starting") return;
    // The ended agent stays listed without its session until the shell is in front.
    if (other !== undefined) return saw(saved, progress, { reason: other });
    if (home === undefined) return await this.stop(saved, "no-home-pane");
    const { pane, restored } = home;
    const checked = await this.sweep.refusal(record, records, pane, lists, saved);
    if (!this.sweep.current(epoch)) return;
    if ("reason" in checked) return await this.refused(saved, progress, checked.reason);
    if (!await this.mayStart(record.agentKind, saved, restored, lists, progress)) return;
    if (!await this.atPrompt(record.agentKind, saved, pane.paneId, progress, epoch)) return;
    progress.busy = true;
    // Where the start cannot be had, such as under an upgrade's lock, the time runs on.
    const launched = await this.sweep.launch(record.cairnAgentId,
      async () => await this.start(record, saved, pane, checked.folder, progress, epoch).finally(() => { delete progress.busy; }));
    if (!launched) delete progress.busy;
  }

  /** An unread pane folder may still be read; any other refusal stands. */
  private async refused(saved: SavedSwitch, progress: Progress, reason: string): Promise<void> {
    if (reason === "waiting") return saw(saved, progress, { reason: "start-refused", detail: "Pane unread" });
    await this.stop(saved, "start-refused", reason);
  }

  private async mayStart(kind: AgentIdentityRecord["agentKind"], saved: SavedSwitch, restored: boolean, lists: RestartLists, progress: Progress): Promise<boolean> {
    if (restored && !await this.sweep.restoreOff(lists.generation)) {
      saw(saved, progress, { reason: "start-refused", detail: "Herdr restores agents itself" });
      return false;
    }
    // A wait for a free place behind other starts does not count.
    if (this.sweep.full()) delete progress.since;
    if (this.waitsOutMove(kind, saved, progress)) return false;
    if (this.sweep.now() < (progress.until ?? 0)) return false;
    if (this.sweep.ready()) return true;
    saw(saved, progress, { reason: "start-refused", detail: "Machine not ready" });
    return false;
  }

  /** Left as it is, before anything is launched: a launch that ends runs the sweep again at once. */
  private heldByMove(kind: AgentIdentityRecord["agentKind"], saved: SavedSwitch): boolean {
    const needsGateway = kind === "muse" || typeof saved.paidKey === "string" || saved.expectedRoute?.label === GATEWAY_ROUTE_LABEL
      || saved.expectedRoute?.label === GEMINI_GATEWAY_ROUTE_LABEL;
    return needsGateway && this.sweep.gatewaysMoving?.() === true;
  }

  /** A move of the gateways is a wait like the one for a free place, so its time does not count. */
  private waitsOutMove(kind: AgentIdentityRecord["agentKind"], saved: SavedSwitch, progress: Progress): boolean {
    const held = this.heldByMove(kind, saved);
    if (held) progress.moving = true;
    return held;
  }

  /** True only in an empty shell at its own prompt; otherwise the switch waits or ends here. */
  private async atPrompt(kind: AgentIdentityRecord["agentKind"], saved: SavedSwitch, paneId: string, progress: Progress, epoch: number): Promise<boolean> {
    const shell = await this.sweep.shellState(paneId);
    if (shell === "not proved empty") this.pause(progress);
    const prompt = await this.prompt(paneId, shell);
    if (!this.sweep.current(epoch)) return false;
    // A person's Start types once where nothing can tell.
    const tapped = this.tapped(saved);
    if (prompt === "unknown" && !tapped) {
      await this.stop(saved, "start-refused", UNPROVED);
      return false;
    }
    if (prompt === "busy" || prompt === "unread") {
      // A startup file may still run.
      saw(saved, progress, { reason: "start-refused", detail: prompt === "busy" ? BUSY : UNPROVED });
      return false;
    }
    // The move can begin while the prompt is read.
    return !this.waitsOutMove(kind, saved, progress);
  }

  /** All that may pass by itself has one start's time, counted together. */
  private async expire(saved: SavedSwitch, progress: Progress): Promise<void> {
    if (progress.moving) {
      delete progress.since;
      return;
    }
    progress.since ??= this.sweep.now();
    if (this.sweep.now() - progress.since < LOCAL_RESUME_BUDGET_MS) return;
    const { reason, detail } = progress.look ?? { reason: saved.state === "starting" ? "start-unconfirmed" : "start-refused" };
    await this.stop(saved, reason, detail);
  }

  /** A start on its way may not show in its pane yet, so its time decides; otherwise the switch closes at once. */
  private async seenNotHere(saved: SavedSwitch, progress: Progress): Promise<void> {
    if (saved.state !== "starting") return await this.close(saved, "other-process");
    progress.look = { reason: "other-process" };
  }

  /** A process is on the conversation: the switch is done, or it ends here. */
  private async found(record: AgentIdentityRecord, saved: SavedSwitch, pane: ListedPane | undefined, lists: RestartLists,
    progress: Progress): Promise<void> {
    // A home that is not known is not proof of another process; a list showing the conversation in a pane is.
    const waited: Look = saved.state === "starting" ? { reason: "start-unconfirmed" } : { reason: "other-process" };
    if (pane === undefined) {
      progress.look = waited;
      const shown = [...lists.agents.map((agent) => listedTuple(agent)?.value), ...lists.panes.map((other) => other.session?.value)];
      if (shown.includes(saved.sessionId)) await this.close(saved, "other-process");
      return;
    }
    const here = await this.sweep.holds(record, pane.paneId);
    if (here === undefined) {
      progress.look = waited;
      return;
    }
    if (!here) return await this.heldOutsidePane(record, saved, pane, lists, progress);
    const info = await this.sweep.processInfo(pane.paneId);
    const muse = record.agentKind === "muse";
    const pid = muse ? await this.foregroundMuse(saved, info) : agentProcessId(info);
    if (muse && pid !== here) {
      progress.look = waited;
      return;
    }
    const birth = pid === undefined ? undefined : await this.sweep.switches.readBirth(pid);
    // The process the switch was asked for is still ending.
    if (birth === undefined || (birth.pid === saved.process.pid && birth.startedAtMs === saved.process.startedAtMs)) {
      progress.look = waited;
      return;
    }
    const argv = harnessArgv(info);
    if (!await this.acceptsArgv(record.agentKind, saved, argv)) return;
    // Ready once Herdr lists it in the pane.
    const listed = lists.agents.find((agent) => agent.pane_id === pane.paneId && listedTuple(agent)?.value === saved.sessionId);
    if (listed === undefined) {
      progress.look = waited;
      return;
    }
    if (!await this.recordsWantedMode(record, saved, progress, info, argv, birth)) return;
    if (!await this.prepareConfirmation(record, saved, listed, info, birth)) {
      progress.look = waited;
      return;
    }
    await this.sweep.switches.complete(saved.id, { paneId: pane.paneId, terminalId: pane.terminalId, process: birth,
      ...(saved.launch === undefined ? {} : { modelPair: chosenSwitchModel(saved.launch) }) });
    this.sweep.log(`switch ${saved.id}: switched`);
    await this.nameAgain(saved, pane.paneId, listed.name, record.lastName);
  }

  private async prepareConfirmation(record: AgentIdentityRecord, saved: SavedSwitch, listed: RawAgentSnapshot, info: unknown,
    birth: ProcessIdentity): Promise<boolean> {
    if (record.agentKind === "muse") return await this.sameForegroundMuse(saved, listed.pane_id, birth);
    if (record.agentKind !== "gemini" || saved.launch === undefined || this.sweep.switches.prepareGeminiSwitch === undefined) return true;
    const stage = await this.sweep.switches.prepareGeminiSwitch(listed, info, birth, saved.id);
    if (stage === undefined) return false;
    const current = await this.sweep.processInfo(listed.pane_id);
    if (agentProcessId(current) !== birth.pid || (await this.sweep.switches.readBirth(birth.pid))?.startedAtMs !== birth.startedAtMs) return false;
    stage();
    return true;
  }

  private async foregroundMuse(saved: SavedSwitch, info: unknown): Promise<number | undefined> {
    const { platform, procRoot } = this.sweep;
    return await museInFront(info, { platform, ...(procRoot === undefined ? {} : { procRoot }) }).catch((error: unknown) => {
      this.sweep.log(`switch ${saved.id}: foreground Muse unread`, error);
      return undefined;
    });
  }

  private async sameForegroundMuse(saved: SavedSwitch, paneId: string, birth: ProcessIdentity): Promise<boolean> {
    const pid = await this.foregroundMuse(saved, await this.sweep.processInfo(paneId));
    return pid === birth.pid && (await this.sweep.switches.readBirth(pid))?.startedAtMs === birth.startedAtMs;
  }

  private async heldOutsidePane(record: AgentIdentityRecord, saved: SavedSwitch, pane: ListedPane,
    lists: RestartLists, progress: Progress): Promise<void> {
    if (record.agentKind === "muse" && !lists.agents.some(agent => agent.pane_id !== pane.paneId
      && listedTuple(agent)?.value === saved.sessionId)) {
      progress.look = { reason: "other-process" };
      return;
    }
    await this.seenNotHere(saved, progress);
  }

  private async acceptsArgv(kind: AgentIdentityRecord["agentKind"], saved: SavedSwitch, argv: readonly string[] | undefined): Promise<boolean> {
    if (kind !== "muse" && kind !== "codex" && argv === undefined) {
      await this.stop(saved, "mode-unread");
      return false;
    }
    if (argv !== undefined && otherArgvMode(kind, argv, saved.permissionMode)) {
      await this.close(saved, "other-mode");
      return false;
    }
    if (kind !== "gemini" || saved.launch === undefined) return true;
    const runs = argv === undefined ? undefined : geminiPair(geminiLaunch(argv));
    if (runs !== undefined && sameGeminiPair(runs, chosenSwitchModel(saved.launch))) return true;
    await this.close(saved, "other-model");
    return false;
  }

  /** A start names its agent only once it confirms it, so one cut short by a connector restart has no name. */
  private async nameAgain(saved: SavedSwitch, paneId: string, listed: string | null | undefined, name: string | undefined): Promise<void> {
    if (listed || name === undefined) return;
    try {
      // The lists are old by now: only a reading taken here says whose pane this is and whether it has a name.
      const current = await this.sweep.switches.listedAgent(paneId);
      await renameUnnamed({ stillThat: () => Promise.resolve(current?.sessionId === saved.sessionId),
        listedName: () => Promise.resolve(current?.name), rename: async () => await this.sweep.switches.rename(paneId, name) });
    } catch (error: unknown) {
      this.sweep.log(`switch ${saved.id}: name not restored`, error);
    }
  }

  /** True where nothing says the new process runs in the other mode; otherwise the switch is closed or waits here. */
  private async runsInWantedMode(saved: SavedSwitch, progress: Progress, info: unknown, argv: readonly string[],
    startedAtMs: number): Promise<boolean> {
    const mode = await this.sweep.switches.readMode(saved.sessionId, startedAtMs);
    let other = mode !== undefined && (mode === "bypass" ? "bypass" : "default") !== saved.permissionMode;
    // Before its first prompt Claude records no mode: settings can start it in bypass, or hold it at the warning screen.
    if (mode === undefined) {
      const named = await this.sweep.switches.settingsBypass(argv, harnessCwd(info, process.platform) ?? saved.home.agentFolder ?? saved.home.cwd);
      if (named === "unread" || (named === "warns" && saved.permissionMode === "bypass")) {
        progress.look = { reason: "mode-unread" };
        return false;
      }
      other = saved.permissionMode === "default" && named !== "none";
    }
    if (other) await this.close(saved, "other-mode");
    return !other;
  }

  /** agy has no other record of its mode than the arguments just read. */
  private async recordsWantedMode(record: AgentIdentityRecord, saved: SavedSwitch, progress: Progress, info: unknown,
    argv: readonly string[] | undefined, { pid, startedAtMs }: ProcessIdentity): Promise<boolean> {
    const { agentKind, launchProcess, launchedAtMs } = record;
    if (agentKind === "muse") {
      const launchAt = launchProcess?.pid === pid && launchProcess.startedAtMs === startedAtMs ? launchedAtMs : undefined;
      // The list confirming exit can arrive after the replacement's resume marker.
      const sinceMs = Math.max(startedAtMs, saved.endSentAtMs ?? startedAtMs, launchAt ?? startedAtMs);
      return await this.runsInCommittedMode(saved, progress, () => this.sweep.switches.readMuseMode?.(saved.sessionId, sinceMs));
    }
    if (agentKind === "codex") {
      if (saved.codexSpeed !== undefined) {
        const speed = await this.sweep.switches.readCodexSpeed?.(saved.sessionId, startedAtMs).catch((error: unknown) => {
          this.sweep.log(`switch ${saved.id}: Codex speed unread`, error);
          return undefined;
        });
        if (speed === undefined) {
          progress.look = { reason: "start-unconfirmed", detail: AGENT_SWITCH_REFUSALS.speedUnread };
          return false;
        }
        if (speed !== saved.codexSpeed) {
          await this.end(saved, "closed", "start-refused", AGENT_SWITCH_REFUSALS.otherSpeed);
          return false;
        }
      }
      return await this.runsInCommittedMode(saved, progress, async () => {
        const record = await this.sweep.switches.readCodexMode(saved.sessionId);
        const permissionSwitch = isPermissionSwitch(saved);
        const cutAtMs = permissionSwitch ? saved.goneAtMs ?? startedAtMs : startedAtMs;
        const found = codexProcessPermissionMode({
          record: record ?? { kind: "unread" }, argv, sessionId: saved.sessionId, processStartedAtMs: startedAtMs, cutAtMs,
        });
        return permissionSwitch && found?.source !== "record" ? undefined : found?.mode;
      });
    }
    return agentKind !== "claude" || (argv !== undefined && await this.runsInWantedMode(saved, progress, info, argv, startedAtMs));
  }

  private async runsInCommittedMode(saved: SavedSwitch, progress: Progress,
    read: () => Promise<string | undefined> | undefined): Promise<boolean> {
    const mode = await read()?.catch((error: unknown) => {
      this.sweep.log(`switch ${saved.id}: committed mode unread`, error);
      return undefined;
    });
    if (mode !== "default" && mode !== "bypass") {
      progress.look = { reason: "mode-unread" };
      return false;
    }
    const other = mode !== saved.permissionMode;
    if (other) await this.close(saved, "other-mode");
    return !other;
  }

  private async start(record: AgentIdentityRecord, saved: SavedSwitch, pane: ListedPane, folder: string, progress: Progress,
    epoch: number): Promise<void> {
    const { paneId, terminalId } = pane;
    if (!await this.mark(saved, pane, record.agentKind === "muse")) return this.pause(progress);
    // Nothing is typed after a changed connection.
    if (!this.sweep.current(epoch)) return await this.takeBack(saved);
    delete progress.since;
    let held: string | undefined;
    const claude = record.agentKind === "claude";
    try {
      // A Gemini start takes its route from the conversation's own record.
      // A Codex start takes the machine's own route, as after a Herdr restart.
      const way = !claude ? {} : saved.expectedRoute === undefined ? { ownLogin: true as const } : { expectedRoute: saved.expectedRoute };
      await this.sweep.resume({ type: "session.resume", kind: resumeKind(record.agentKind), unasked: true, switchId: saved.id,
        name: record.lastName!, paneId, terminalId,
        cwd: saved.home.cwd, sessionId: saved.sessionId, ...(folder === pane.cwd ? {} : { startFolder: folder }),
        permissionMode: saved.permissionMode, paidKey: saved.paidKey ?? null,
        ...namedMode(record.agentKind, saved),
        ...modelResume(saved.launch),
        ...(saved.codexSpeed === undefined ? {} : { codexSpeed: saved.codexSpeed, ownLogin: true as const }),
        ...(saved.agentRole === undefined ? {} : { agentRole: saved.agentRole }),
        ...way,
        // No list proves what is in a terminal now; only this reading, right before each line, does.
        readyLine: async () => {
          held = await this.notFree(record, saved, pane);
          if (held === undefined) return "ready";
          if (held === UNPROVED && this.tapped(saved)) {
            // The line goes out now, so a lost reply is looked for and never typed again.
            held = undefined;
            return "unproved";
          }
          return held === BUSY || held === UNREAD || held === MUSE_LOCK_UNREADABLE ? "busy" : "refused";
        } });
    } catch (error: unknown) {
      this.sweep.log(`restart sweep: switch start not confirmed${held === undefined ? "" : `: ${held}`}`, error);
      // A line refused for its shell ends the start here: no agent start was sent.
      if (held === UNPROVED || held === BUSY || held === UNREAD) {
        return await this.stop({ ...saved, state: "starting" }, "start-refused", held === BUSY ? BUSY : UNPROVED);
      }
      if (held === AGENT_SWITCH_REFUSALS.geminiElsewhere) {
        this.pause(progress);
        return await this.takeBack(saved, held);
      }
      await this.refusedStart(saved, progress, error, held, record.agentKind);
    }
  }

  private async refusedStart(saved: SavedSwitch, progress: Progress, error: unknown, held: string | undefined,
    agentKind: string): Promise<void> {
    // Anything that may have reached the pane is looked for, never typed again.
    if (!(error instanceof LocalResumeRefusal)) return;
    if (saved.launch !== undefined && error.code === "gemini-model-mismatch") {
      return await this.close({ ...saved, state: "starting" }, "other-model");
    }
    if (!error.unwritten) return;
    progress.failures = (progress.failures ?? 0) + 1;
    // A Gemini refusal that passes by itself is judged as for a restart.
    const verdict = agentKind === "muse" ? museRefusalVerdict(error.code, error.refusalCause)
      : agentKind === "gemini" ? geminiRefusalVerdict(error.code, error.refusalCause) : undefined;
    const passes = verdict?.retry ?? this.sweep.passes(error);
    if (!passes || progress.failures >= REFUSALS_BEFORE_STOPPING) {
      return await this.stop({ ...saved, state: "starting" }, "start-refused", held ?? verdict?.reason ?? this.sweep.refusalWords(error));
    }
    this.pause(progress);
    await this.takeBack(saved, held);
  }

  private async notFree(record: AgentIdentityRecord, saved: SavedSwitch, { paneId, terminalId }: ListedPane): Promise<string | undefined> {
    try {
      const now = await this.sweep.switches.readPane(paneId);
      if (now?.terminalId !== terminalId) return "Terminal changed";
      if (record.agentKind !== "muse" && now.session !== undefined && now.session.value !== saved.sessionId) return "Pane taken";
      // Without a session it may be the ended agent, still named.
      if (now.agent !== undefined) return now.session === undefined ? BUSY : "Pane taken";
      const live = await this.sweep.runningElsewhere(record);
      if (live === "another agy") return AGENT_SWITCH_REFUSALS.geminiElsewhere;
      if (live === undefined && record.agentKind === "muse") return MUSE_LOCK_UNREADABLE;
      if (live !== false) return "Conversation open elsewhere";
      // Last, because the question before it is slow and Ctrl+C would reach a program begun meanwhile.
      const prompt = await this.prompt(paneId, await this.sweep.shellState(paneId));
      if (prompt === "prompt") return undefined;
      return prompt === "busy" ? BUSY : prompt === "unread" ? UNREAD : UNPROVED;
    } catch (error: unknown) {
      this.sweep.log(`restart sweep: pane ${paneId}: unread before the start`, error);
      return "Pane unread";
    }
  }

  /** Windows alone lets a person's Start type where nothing can tell. */
  private tapped(saved: SavedSwitch): boolean {
    return saved.byPerson === true && this.sweep.platform === "win32";
  }

  private async prompt(paneId: string, shell: "empty" | "not empty" | "not proved empty"): Promise<PromptState> {
    if (shell !== "empty") return "busy";
    return await this.sweep.switches.shellPrompt(await this.sweep.processInfo(paneId));
  }

  /**
   * True only once the store reads back the mark. The pane typed into becomes the switch's home in the same write,
   * because a Herdr run forgets the home of an agent that is back.
   */
  private async mark(saved: SavedSwitch, { paneId, terminalId }: ListedPane, muse: boolean): Promise<boolean> {
    // Another start's mark reads back the same, so only this write's own counts.
    let own = false;
    await this.sweep.switches.update(saved.id, (current) => {
      own = current.state === "waiting" && current.launch?.next === saved.launch?.next;
      if (!own) return undefined;
      // Muse still uses the end dispatch time to bound the session log read.
      const next = muse ? current : without(current, "endSentAtMs");
      return { ...without(next, "detail", "endSettled", "byPerson"), state: "starting", written: true, home: { ...current.home, paneId, terminalId } };
    });
    const stored = await this.sweep.switches.read(saved.id);
    return own && stored?.state === "starting" && stored.written === true;
  }

  /** Only where no agent start was sent; a setup line may have been. */
  private async takeBack(saved: SavedSwitch, detail?: string): Promise<void> {
    await this.sweep.switches.update(saved.id, (current) => {
      if (current.state !== "starting") return undefined;
      return { ...without(current, "written", "detail"), state: "waiting", ...(detail === undefined ? {} : { detail }) };
    });
  }

  private async stop(saved: SavedSwitch, reason: NonNullable<SavedSwitch["reason"]>, detail?: string): Promise<void> {
    await this.end(saved, "stopped", reason, detail);
  }

  private async close(saved: SavedSwitch, reason: NonNullable<SavedSwitch["reason"]>): Promise<void> {
    await this.end(saved, "closed", reason);
  }

  private async end(saved: SavedSwitch, state: "stopped" | "closed", reason: NonNullable<SavedSwitch["reason"]>, detail?: string): Promise<void> {
    // Start on the row begins with a fresh count.
    this.progress.delete(saved.id);
    let ended = false;
    await this.sweep.switches.update(saved.id, (current) => {
      // Cancelled or moved on since it was judged.
      if (current.state !== saved.state || current.launch?.next !== saved.launch?.next) return undefined;
      ended = true;
      return { ...without(current, "detail"), state, reason, ...(detail === undefined ? {} : { detail }) };
    });
    if (ended) this.sweep.log(`switch ${saved.id}: ${state} (${reason})`);
  }

  private pause(progress: Progress): void {
    progress.until = this.sweep.now() + FIRST_PAUSE_MS * 2 ** Math.min(progress.failures ?? 0, 5);
  }
}

function resumeKind(agentKind: string): LocalResume["kind"] {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "muse" ? agentKind : "gemini";
}

function otherArgvMode(agentKind: string, argv: readonly string[], wanted: SavedSwitch["permissionMode"]): boolean {
  if (agentKind === "codex" || agentKind === "muse") return false;
  const bypass = agentKind === "gemini" ? geminiArgvBypass(argv) : claudeArgvBypass(argv);
  return (bypass ? "bypass" : "default") !== wanted;
}

/** Why the pane is another agent's now, going by a list. */
function otherInPane(pane: ListedPane, agents: readonly RawAgentSnapshot[], sessionId: string, useHeldFile: boolean):
  "conversation-changed" | "other-process" | undefined {
  const inPane = agents.filter((agent) => agent.terminal_id === pane.terminalId);
  if (useHeldFile) return pane.agent !== undefined || inPane.length > 0 ? "other-process" : undefined;
  const listed = inPane.map((agent) => listedTuple(agent)?.value);
  if ([...listed, pane.session?.value].some((value) => value !== undefined && value !== sessionId)) return "conversation-changed";
  return listed.includes(undefined) || (pane.agent !== undefined && pane.session === undefined) ? "other-process" : undefined;
}
