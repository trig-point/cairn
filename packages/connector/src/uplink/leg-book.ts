import { OwnedSocket, describeError, neverThrows, type UplinkSocket } from "./socket.ts";

/**
 * One session leg's lifetime. `failed` and `closed` are terminal and both mean the leg is gone: the
 * difference is only whether the sidecar was told the observation died.
 */
export type LegState = "dialing" | "open" | "bound" | "failed" | "closed";

const LEG_TRANSITIONS: Readonly<Record<LegState, readonly LegState[]>> = {
  dialing: ["open", "failed", "closed"],
  open: ["bound", "failed", "closed"],
  bound: ["failed", "closed"],
  failed: [],
  closed: [],
};

const TERMINAL_LEG_STATES: ReadonlySet<LegState> = new Set<LegState>(["failed", "closed"]);

export type LegObserver = Readonly<{ close(): void }>;

/** A resource whose owner asked it to go and could not make it. Nothing else is worth reporting. */
export type LeakedResource = Readonly<{
  label: string;
  reason: string;
}>;

/**
 * One leg and the two resources it owns: the daemon observation feeding it and the socket carrying
 * it out. Nothing else may hold either, so releasing the leg releases them both.
 */
export type SessionLeg<TObserver extends LegObserver = LegObserver> = {
  readonly observationId: string;
  readonly link: OwnedSocket;
  readonly observer: TObserver;
  state: LegState;
  observerReleased: boolean;
  /** Settled when the leg becomes terminal, so no caller is left awaiting a leg that is gone. */
  whenGone: (() => void) | undefined;
};

export type LegBookOptions<TObserver extends LegObserver = LegObserver> = Readonly<{
  closeGraceMs: number;
  onDiagnostic: (message: string, error?: unknown) => void;
  /** Runs on a terminal transition before either resource is released, while the leg still reads. */
  onTerminal: (leg: SessionLeg<TObserver>) => void;
}>;

/**
 * The one writer of the leg map, and the one place a leg's resources are released. Every terminal
 * transition attempts every release independently, so a resource that refuses to go can never take
 * another resource, another leg, or the caller's own next step down with it.
 */
export class LegBook<TObserver extends LegObserver = LegObserver> {
  private readonly legs = new Map<string, SessionLeg<TObserver>>();
  private readonly leaked: LeakedResource[] = [];
  private readonly options: LegBookOptions<TObserver>;

  public constructor(options: LegBookOptions<TObserver>) {
    // The diagnostic channel is guarded once, here, so no transition below has to ask whether
    // reporting what it is doing can stop it doing it.
    this.options = { ...options, onDiagnostic: neverThrows(options.onDiagnostic) };
  }

  public get size(): number {
    return this.legs.size;
  }

  public get states(): readonly LegState[] {
    return [...this.legs.values()].map((leg) => leg.state);
  }

  public get observationIds(): readonly string[] {
    return [...this.legs.keys()];
  }

  /** Resources this connector asked to go and could not release, kept so a leak is countable. */
  public get leakedResources(): readonly LeakedResource[] {
    return this.leaked;
  }

  public get(observationId: string): SessionLeg<TObserver> | undefined {
    return this.legs.get(observationId);
  }

  public values(): readonly SessionLeg<TObserver>[] {
    return [...this.legs.values()];
  }

  /** For a resource whose owner is not the book itself, so one ledger holds every failed release. */
  public noteLeak(label: string, reason: string): void {
    this.recordLeak(label, reason);
  }

  public ownSocket(socket: UplinkSocket, label: string): OwnedSocket {
    return new OwnedSocket(socket, label, {
      closeGraceMs: this.options.closeGraceMs,
      onDiagnostic: this.options.onDiagnostic,
      onLeaked: (leakedLabel, reason) => {
        this.recordLeak(leakedLabel, reason);
      },
    });
  }

  /**
   * The absent to dialing transition. Every other write to the map is a move, so a leg cannot enter
   * or leave it except through a transition this book performed.
   */
  public admit(
    observationId: string,
    link: OwnedSocket,
    observer: TObserver,
  ): SessionLeg<TObserver> {
    const leg: SessionLeg<TObserver> = {
      observationId,
      link,
      observer,
      state: "dialing",
      observerReleased: false,
      whenGone: undefined,
    };
    this.legs.set(observationId, leg);
    return leg;
  }

  public move(leg: SessionLeg<TObserver>, next: LegState, reason: string): boolean {
    if (!LEG_TRANSITIONS[leg.state].includes(next)) {
      if (leg.state !== next) {
        this.options.onDiagnostic(
          `session leg ${leg.observationId} cannot move from ${leg.state} to ${next} (${reason})`,
        );
      }
      return false;
    }
    leg.state = next;
    if (!TERMINAL_LEG_STATES.has(next)) {
      return true;
    }
    if (this.legs.get(leg.observationId) === leg) {
      this.legs.delete(leg.observationId);
    }
    this.runIsolated(`session leg ${leg.observationId} terminal hook`, () => {
      this.options.onTerminal(leg);
    });
    this.releaseObserver(leg);
    leg.link.release(reason);
    this.runIsolated(`session leg ${leg.observationId} waiter`, () => {
      leg.whenGone?.();
    });
    return true;
  }

  private releaseObserver(leg: SessionLeg<TObserver>): void {
    try {
      leg.observer.close();
      leg.observerReleased = true;
    } catch (error: unknown) {
      const reason = describeError(error);
      this.options.onDiagnostic(
        `session leg ${leg.observationId} could not close its observation`,
        error,
      );
      this.recordLeak(`session leg ${leg.observationId} observation`, reason);
    }
  }

  private runIsolated(label: string, step: () => void): void {
    try {
      step();
    } catch (error: unknown) {
      this.options.onDiagnostic(`${label} threw`, error);
    }
  }

  private recordLeak(label: string, reason: string): void {
    this.leaked.push({ label, reason });
    this.options.onDiagnostic(`${label} leaked: ${reason}`);
  }
}
