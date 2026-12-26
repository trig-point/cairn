/**
 * Unsent composer drafts, one per pane.
 *
 * Threat model. A pane has one draft. The sidecar can list two occupants in one pane for a single
 * roster after a replacement (packages/sidecar/src/feed/consumer.ts:1073). In that window both
 * rows show the same draft, and it belongs to whichever agent the operator last edited it under
 * (typed, added or removed an image, or sent); opening or rendering an agent never moves it.
 * Release follows that owner: only the owner's departure without a successor releases the draft,
 * and a draft nobody has edited is released by nothing. Any other case that needs two occupants
 * listed in one pane at once is out of scope.
 */
import { useEffect, useSyncExternalStore } from "react";

import { takePhotoNote } from "./photoNote.ts";
import { DraftImageList, type DraftAttachment } from "../send/index.ts";
import type { AgentRow, FleetSnapshot } from "../../shared/fleet/model.js";
import { useFleetSource } from "../../shared/fleet/source.js";

/** A sent message, kept until the machine says whether it refused it. */
export type HeldDraft = Readonly<{ requestId: string; text: string; route: string; drafts: readonly DraftAttachment[] }>;

/** The unsent composer state of one pane: its text, the route it was written for, and its images. */
export interface ComposerDraft {
  /** Changes only when a released pane starts a new draft, so the composer remounts empty. */
  readonly id: number;
  readonly paneKey: string;
  /** A photo was lost with the page; said until the draft is next edited. */
  photoLost: boolean;
  /** The agent is gone, so nothing added now would be seen. */
  released: boolean;
  text: string;
  /** The route the draft was last edited for; null while the draft is empty. */
  route: string | null;
  readonly images: DraftImageList;
  /** Sends not yet settled or returned, oldest first; they settle whenever this pane's composer is open. */
  held: readonly HeldDraft[];
}

type PaneIdentity = Readonly<Pick<AgentRow, "machine" | "paneId">>;
type PaneOccupant = PaneIdentity & Readonly<{ id: string; occurrenceId?: string | undefined }>;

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

/** Unsent drafts by pane, held in memory for the life of the page. */
class ComposerDrafts {
  readonly #drafts = new Map<string, ComposerDraft>();
  readonly #owners = new Map<string, DraftOwner>();
  readonly #handledDepartures = new Set<string>();
  readonly #listeners = new Set<() => void>();
  readonly #createImages: () => DraftImageList;
  #nextId = 1;
  readonly #lostPhoto = takePhotoNote();
  #restored = false;

  public constructor(createImages: () => DraftImageList) {
    this.#createImages = createImages;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  public draftFor(paneKey: string): ComposerDraft {
    const existing = this.#drafts.get(paneKey);
    if (existing !== undefined) {
      return existing;
    }
    const lost = this.#lostPhoto?.pane === paneKey && !this.#restored ? this.#lostPhoto : null;
    this.#restored ||= lost !== null;
    const created: ComposerDraft = {
      id: this.#nextId, paneKey, photoLost: lost !== null, released: false,
      text: lost?.text ?? "", route: lost?.route ?? null, images: this.#createImages(), held: [],
    };
    this.#nextId += 1;
    this.#drafts.set(paneKey, created);
    return created;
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

  /**
   * Follows each owner through the feed, then releases a pane's draft when its owner is reported
   * gone with no successor. A departure of any other occupant of the pane releases nothing, and
   * each departure is acted on once.
   */
  public follow(snapshot: Pick<FleetSnapshot, "agents" | "departures">): void {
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
    draft.released = true;
    draft.images.dispose();
    for (const held of draft.held) {
      draft.images.discard(held.drafts);
    }
    draft.held = [];
    return true;
  }
}

const browserPreviews = {
  create: (file: Blob): string => URL.createObjectURL(file),
  revoke: (url: string): void => URL.revokeObjectURL(url),
};

const pageComposerDrafts = new ComposerDrafts(() => new DraftImageList(browserPreviews));

/** The pane's current draft; after a release it is a fresh one. Reading it never claims it. */
export function useComposerDraft(pane: PaneIdentity): ComposerDraft {
  const paneKey = composerPaneKey(pane);
  const readDraft = (): ComposerDraft => pageComposerDrafts.draftFor(paneKey);
  return useSyncExternalStore(pageComposerDrafts.subscribe, readDraft, readDraft);
}

/** Called on every edit of a pane's draft, so the agent it was edited under owns it. */
export function claimComposerDraft(occupant: PaneOccupant): void {
  pageComposerDrafts.claim(occupant);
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
