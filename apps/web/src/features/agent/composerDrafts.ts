/**
 * Unsent composer drafts, one per pane.
 *
 * Threat model. A pane has one draft. The sidecar can list two occupants in one pane for a single
 * roster after a replacement (packages/sidecar/src/feed/consumer.ts:1073). In that window both
 * rows show the same draft, and it belongs to whichever agent the operator last edited it under
 * (typed, added or removed an image, or sent); opening or rendering an agent never moves it.
 * The owner is gone when a departure without a successor names it, or its machine's complete
 * roster does not list its terminal in the pane; its draft is then released. A draft nobody has
 * edited has no owner. Other cases that need two occupants listed in one pane are out of scope.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { InputLineRows } from "@cairn/contract";

import { clearPhotoNote, refusePhoto, takePhotoNote, type PhotoNote } from "./photoNote.ts";
import { DraftImageList, type DraftAttachment } from "../send/index.ts";
import { machineRosterComplete } from "../../shared/fleet/derive.ts";
import type { AgentRow, FleetSnapshot } from "../../shared/fleet/model.ts";
import { useFleetSource } from "../../shared/fleet/source.ts";

const KEPT_DRAFTS_KEY = "cairn.drafts-kept";

type KeptComposerDraft = Readonly<{
  paneKey: string;
  text: string;
  route: string | null;
  terminalId?: string;
  occurrenceIds?: readonly string[];
  canceled?: readonly CanceledDraft[];
}>;

/** A canceled message waiting above the box until edited, discarded, or its agent leaves. */
export type CanceledDraft = Readonly<{
  sendId: string;
  text: string;
  route: string;
  images: readonly string[];
}>;

/** A sent message, kept until the machine says whether it refused it. */
export type HeldDraft = Readonly<{ requestId: string; text: string; route: string; drafts: readonly DraftAttachment[] }> & {
  /** Set once the notice has shown its rows, so a cleared notice does not come back with them. */
  rowsShown?: true;
};

/** The unsent composer state of one pane: its text, the route it was written for, and its images. */
export interface ComposerDraft {
  /** Changes only when a released pane starts a new draft, so the composer remounts empty. */
  readonly id: number;
  readonly paneKey: string;
  /** A photo was lost with the page; said until the draft is next edited. */
  photoLost: boolean;
  text: string;
  /** The route the draft was last edited for; null while the draft is empty. */
  route: string | null;
  readonly images: DraftImageList;
  /** Sends not yet settled or returned, oldest first; they settle whenever this pane's composer is open. */
  held: readonly HeldDraft[];
  /** Canceled messages waiting above the box, oldest first; released with the draft. */
  canceled: readonly CanceledDraft[];
  /** Send IDs already returned or discarded on this draft, so each comes back at most once. */
  readonly canceledReturned: Set<string>;
  /** The text that held a send back, until it is cleared or the next send. */
  inputLine?: InputLineRows | undefined;
  /** What to say about this draft the next time a box shows it. */
  notice?: string | undefined;
  /** The box that shows this draft, while one does; a change from outside it goes through here. */
  box?: Readonly<{
    write(change: (current: string) => string): void;
    notice(text: string | null): void;
    inputLine(rows: InputLineRows | undefined): void;
    canceled(entries: readonly CanceledDraft[]): void;
  }> | undefined;
}

type PaneIdentity = Readonly<Pick<AgentRow, "machine" | "paneId">>;
export type PaneOccupant = PaneIdentity & Readonly<{ id: string; occurrenceId?: string | undefined; sessionId?: string | null | undefined }>;

/**
 * The occupant a pane's draft was written for: its terminal, and every launch the feed named it
 * under while it held the pane. A feed recovery remints the launch but keeps the terminal.
 */
interface DraftOwner {
  readonly terminalId: string;
  readonly occurrenceIds: Set<string>;
}

/**
 * A draft belongs to the pane the operator types into. Feed recovery, a session arriving and
 * /clear all leave machine and pane unchanged, so none of them moves or drops a draft.
 */
export function composerPaneKey(pane: PaneIdentity): string {
  return `${pane.machine}\u0000${pane.paneId}`;
}

/** The one answer to whether a pane's occupant has left. Until the roster is complete it is not known. */
function occupantGone(snapshot: FleetSnapshot, paneKey: string, isOccupant: (agent: AgentRow) => boolean): boolean {
  return machineRosterComplete(snapshot, paneKey.slice(0, paneKey.indexOf("\u0000")))
    && !snapshot.agents.some((agent) => composerPaneKey(agent) === paneKey && isOccupant(agent));
}

/** A replacement's row arrives after the departure that names it, so it is waited for until reported missing. */
function successorExpected(snapshot: FleetSnapshot, machine: string, owner: DraftOwner): boolean {
  // Listed in another pane, the terminal has left this one.
  return !snapshot.agents.some((agent) => agent.machine === machine && agent.id === owner.terminalId) && snapshot.departures.some((departure) => departure.replacedBy !== undefined
    && departure.successorMissing !== true
    && owner.occurrenceIds.has(departure.replacedBy.occurrenceId)
    && !snapshot.departures.some((later) => later.occurrenceId === departure.replacedBy?.occurrenceId));
}

/** Unsent drafts by pane, held in memory for the life of the page. */
export class ComposerDrafts {
  readonly #drafts = new Map<string, ComposerDraft>();
  readonly #owners = new Map<string, DraftOwner>();
  readonly #handledDepartures = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #createImages: () => DraftImageList;
  #nextId = 1;
  /** Waits for its owner's box, or for the roster to say the owner is gone. */
  #lostPhoto: PhotoNote | null = typeof sessionStorage === "undefined" ? null : takePhotoNote();

  public constructor(createImages: () => DraftImageList) {
    this.#createImages = createImages;
  }

  /** True when a reload would lose attached pictures, canceled pictures, or an unsettled held send. */
  public holdsUncarried(sendStore?: Readonly<{ get(requestId: string): Readonly<{ status: string }> | undefined }>): boolean {
    return [...this.#drafts.values()].some((draft) => draft.images.snapshot.drafts.length > 0 || draft.images.snapshot.reading
      || draft.canceled.some((entry) => entry.images.length > 0)
      || draft.held.some((sent) => {
        const status = sendStore?.get(sent.requestId)?.status;
        return status === "sent" || status === "unknown" || status === "failed";
      }));
  }

  public keep(storage: Pick<Storage, "setItem">): void {
    const composers: KeptComposerDraft[] = [...this.#drafts.values()]
      .filter((draft) => draft.text !== "" || draft.canceled.length > 0)
      .map(({ paneKey, text, route, canceled }) => {
        const owner = this.#owners.get(paneKey);
        // Pictures on canceled entries block automatic reload via holdsUncarried, so only text travels here.
        const keptCanceled = canceled.map(({ sendId, text: entryText, route: entryRoute }) => ({ sendId, text: entryText, route: entryRoute, images: [] }));
        return {
          paneKey, text, route,
          ...(keptCanceled.length === 0 ? {} : { canceled: keptCanceled }),
          ...(owner === undefined ? {} : { terminalId: owner.terminalId, occurrenceIds: [...owner.occurrenceIds] }),
        };
      });
    storage.setItem(KEPT_DRAFTS_KEY, JSON.stringify(composers));
  }

  public restore(storage: Pick<Storage, "getItem" | "removeItem">): void {
    const stored = storage.getItem(KEPT_DRAFTS_KEY);
    if (stored === null) return;
    storage.removeItem(KEPT_DRAFTS_KEY);
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return;
    for (const { paneKey, text, route, terminalId, occurrenceIds, canceled } of parsed as KeptComposerDraft[]) {
      const keptCanceled: CanceledDraft[] = Array.isArray(canceled)
        ? (canceled as unknown[]).flatMap((entry) => {
          if (entry === null || typeof entry !== "object") return [];
          const { sendId, text: entryText, route: entryRoute } = entry as Record<string, unknown>;
          return typeof sendId === "string" && typeof entryText === "string" && typeof entryRoute === "string"
            ? [{ sendId, text: entryText, route: entryRoute, images: [] }]
            : [];
        })
        : [];
      if (typeof paneKey !== "string" || typeof text !== "string" || (text === "" && keptCanceled.length === 0)) continue;
      this.#drafts.set(paneKey, {
        id: this.#nextId, paneKey, photoLost: false, text, route: route ?? null,
        images: this.#createImages(), held: [], canceled: keptCanceled, canceledReturned: new Set(),
      });
      this.#nextId += 1;
      if (terminalId !== undefined) this.#owners.set(paneKey, { terminalId, occurrenceIds: new Set(occurrenceIds) });
    }
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  public draftFor(occupant: PaneOccupant): ComposerDraft {
    const paneKey = composerPaneKey(occupant);
    const note = this.#lostPhoto;
    const lost = note?.pane === paneKey && note.terminalId === occupant.id && note.occurrenceId === occupant.occurrenceId ? note : null;
    const existing = this.#drafts.get(paneKey);
    // An unclaimed draft was opened under another agent, so the returning owner's text replaces it.
    if (existing !== undefined && (lost === null || this.#owners.has(paneKey))) {
      return existing;
    }
    const created: ComposerDraft = {
      id: this.#nextId, paneKey, photoLost: lost !== null,
      text: lost?.text ?? "", route: lost?.route ?? null, images: this.#createImages(), held: [],
      canceled: [], canceledReturned: new Set(),
    };
    this.#nextId += 1;
    this.#drafts.set(paneKey, created);
    if (lost !== null) {
      this.#lostPhoto = null;
      this.claim(occupant);
    }
    return created;
  }

  /** True while this is still the pane's draft and its owner is the given terminal. */
  public holds(draft: ComposerDraft, terminalId: string): boolean {
    return this.#drafts.get(draft.paneKey) === draft && this.#owners.get(draft.paneKey)?.terminalId === terminalId;
  }

  /** An edit under an agent makes it the owner; an edit under another terminal takes it over. */
  public claim(occupant: PaneOccupant): void {
    const paneKey = composerPaneKey(occupant);
    const owner = this.#owners.get(paneKey);
    if (owner === undefined || owner.terminalId !== occupant.id) {
      this.#owners.set(paneKey, { terminalId: occupant.id, occurrenceIds: new Set() });
    }
    this.#noteLaunch(paneKey, occupant);
  }

  /** A picker takes only a draft without an owner, so a look at another agent's changes nothing. */
  public claimFree(occupant: PaneOccupant): void {
    const owner = this.#owners.get(composerPaneKey(occupant));
    if (owner === undefined || owner.terminalId === occupant.id) {
      this.claim(occupant);
    }
  }

  /**
   * Follows each owner through the feed, then releases a pane's draft when its owner is
   * gone with no successor. A departure of any other occupant of the pane releases nothing, and
   * each departure is acted on once.
   */
  public follow(snapshot: FleetSnapshot): void {
    for (const agent of snapshot.agents) {
      this.#noteLaunch(composerPaneKey(agent), agent);
    }
    let released = false;
    for (const departure of snapshot.departures) {
      const departureKey = `${departure.machine}\u0000${departure.occurrenceId}`;
      if (this.#handledDepartures.has(departureKey) || departure.paneId === undefined) {
        continue;
      }
      this.#handledDepartures.add(departureKey);
      const paneKey = composerPaneKey({ machine: departure.machine, paneId: departure.paneId });
      const owner = this.#owners.get(paneKey);
      if (owner?.occurrenceIds.has(departure.occurrenceId) !== true) {
        continue;
      }
      if (departure.replacedBy === undefined) {
        released = this.#release(paneKey) || released;
      } else {
        owner.occurrenceIds.add(departure.replacedBy.occurrenceId);
      }
    }
    for (const [paneKey, owner] of this.#owners) {
      if (occupantGone(snapshot, paneKey, (agent) => agent.id === owner.terminalId) && !successorExpected(snapshot, paneKey.slice(0, paneKey.indexOf("\u0000")), owner)) {
        released = this.#release(paneKey) || released;
      }
    }
    const note = this.#lostPhoto;
    if (note !== null && occupantGone(snapshot, note.pane, (agent) => agent.id === note.terminalId && agent.occurrenceId === note.occurrenceId)) {
      this.#lostPhoto = null;
      refusePhoto();
    }
    if (released) {
      for (const listener of this.#listeners) {
        listener();
      }
    }
  }

  /** A launch listed in the pane under the owner's terminal is the owner, as after a feed recovery. */
  #noteLaunch(paneKey: string, occupant: Pick<PaneOccupant, "id" | "occurrenceId">): void {
    const owner = this.#owners.get(paneKey);
    if (owner !== undefined && owner.terminalId === occupant.id && occupant.occurrenceId !== undefined) {
      owner.occurrenceIds.add(occupant.occurrenceId);
    }
  }

  #release(paneKey: string): boolean {
    this.#owners.delete(paneKey);
    const draft = this.#drafts.get(paneKey);
    if (draft === undefined) {
      return false;
    }
    this.#drafts.delete(paneKey);
    // A photo already on the draft goes with it, so say so.
    if (draft.photoLost || draft.images.snapshot.drafts.length > 0 || draft.images.snapshot.reading) {
      refusePhoto();
    }
    draft.images.dispose();
    for (const held of draft.held) {
      draft.images.discard(held.drafts);
    }
    draft.held = [];
    draft.canceled = [];
    draft.canceledReturned.clear();
    return true;
  }
}

const browserPreviews = {
  create: (file: Blob): string => URL.createObjectURL(file),
  revoke: (url: string): void => URL.revokeObjectURL(url),
};

const pageComposerDrafts = new ComposerDrafts(() => new DraftImageList(browserPreviews));
try {
  if (typeof sessionStorage !== "undefined") pageComposerDrafts.restore(sessionStorage);
} catch (error) {
  console.warn("kept drafts not read", error);
}

export const composerDraftsHoldUncarried = (sendStore?: Readonly<{ get(requestId: string): Readonly<{ status: string }> | undefined }>): boolean =>
  pageComposerDrafts.holdsUncarried(sendStore);

export function keepComposerDrafts(storage: Pick<Storage, "setItem">): void {
  pageComposerDrafts.keep(storage);
}

/** The pane's current draft; after a release it is a fresh one. Reading it never claims it. */
export function useComposerDraft(occupant: PaneOccupant): ComposerDraft {
  const readDraft = (): ComposerDraft => pageComposerDrafts.draftFor(occupant);
  return useSyncExternalStore(pageComposerDrafts.subscribe, readDraft, readDraft);
}

export function composerDraftHolds(draft: ComposerDraft, terminalId: string): boolean {
  return pageComposerDrafts.holds(draft, terminalId);
}

/** The lost photo's words are done with, and so is any note of a picker that never answered. */
export function settleLostPhoto(draft: ComposerDraft): void {
  draft.photoLost = false;
  clearPhotoNote(draft.paneKey);
}

/** Called on every edit of a pane's draft, so the agent it was edited under owns it. */
export function claimComposerDraft(occupant: PaneOccupant): void {
  pageComposerDrafts.claim(occupant);
}

export function claimFreeComposerDraft(occupant: PaneOccupant): void {
  pageComposerDrafts.claimFree(occupant);
}

/** Mounted once for the signed-in app, so an owner's exit releases its draft whatever page is open. */
export function ComposerDraftReleaser(): null {
  const source = useFleetSource();
  useEffect(() => {
    const release = (): void => {
      pageComposerDrafts.follow(source.snapshot());
    };
    release();
    return source.subscribe(release);
  }, [source]);
  return null;
}
