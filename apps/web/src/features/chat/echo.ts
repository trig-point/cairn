import type { ChatSentPrompt } from "@cairn/chat-view/chatTypes";
import { isSlashPrompt, sentImageId, type TranscriptReadMessage } from "@cairn/contract";

export type { ChatSentPrompt };

/** The send fields the chat reads, so the chat does not depend on the send feature's own types. */
interface SendRecordFields {
  readonly id: string;
  readonly kind: "input" | "prompt";
  readonly text: string;
  readonly sentAt: string;
  readonly status: string;
  readonly deliveryNote?: string;
  readonly delivery?: "now" | "queue";
  readonly deliveryOutcome?: "held" | "unconfirmed";
}

/** Statuses that end the wait for a receipt: refused, received, or past the time limit. */
const SETTLED_STATUSES: ReadonlySet<string> = new Set(["failed", "seen", "not-received", "canceled"]);

/**
 * The composer's prompts still waiting for a receipt. A slash command is an instruction to the
 * agent's own interface and carries no ID, so no receipt could ever end its echo.
 */
export function chatSentPrompts(
  sends: readonly SendRecordFields[],
  /** The bytes of a send's images, held only until the machine first replies. */
  imagesOf: (sendId: string) => readonly Readonly<{ data: string }>[] | undefined = () => undefined,
): readonly ChatSentPrompt[] {
  return sends
    .filter((send) => send.kind === "prompt" && !SETTLED_STATUSES.has(send.status) && !isSlashPrompt(send.text))
    .map((send) => toChatEcho(send, imagesOf(send.id)));
}

// Base64 of the JPEG signature; the only other type a send takes is PNG.
const dataUrl = ({ data }: Readonly<{ data: string }>): string => `data:image/${data.startsWith("/9j/") ? "jpeg" : "png"};base64,${data}`;

function toChatEcho(send: SendRecordFields, images: readonly Readonly<{ data: string }>[] | undefined): ChatSentPrompt {
  const echo = { sendId: send.id, text: send.text, sentAt: send.sentAt, ...(images === undefined ? {} : { images: images.map(dataUrl) }) };
  if (send.deliveryOutcome === "held") return { ...echo, statusLabel: "Held" };
  if (send.status === "not-seen" || send.status === "unconfirmed" || send.status === "unknown") {
    return { ...echo, statusLabel: send.deliveryNote === "Prompt not submitted" || send.deliveryNote === "Prompt not sent" ? "Not sent" : "Not confirmed" };
  }
  if (send.delivery === "queue" && (send.status === "sent" || send.status === "delivered" || send.status === "pending")) {
    return { ...echo, statusLabel: "Queued" };
  }
  if (send.delivery === "now" && send.status === "sent") {
    return { ...echo, statusLabel: "Sending" };
  }
  return echo;
}

interface EchoTracking {
  /** Sends from before the chat was first opened or from an earlier session: never shown, still received. */
  readonly hidden: Set<string>;
  /** Each shown echo and the session it was first shown in; null until the agent has one. */
  readonly shown: Map<string, string | null>;
  /** The browser's picture copies by the host's image ID, each kept until the host's picture is drawn, or until its send settles without one. */
  readonly copies: Map<string, string>;
  sessionId: string | null;
}

/** What the echoes read of the send store. */
interface SendFeed {
  get(sendId: string): Readonly<{ status: string; pageImageIds?: readonly string[] }> | undefined;
  subscribe(listener: () => void): () => void;
}

function forgetCopies(copies: Map<string, string>, isGone: (sendId: string, imageId: string) => boolean): void {
  for (const imageId of copies.keys()) {
    if (isGone(imageId.slice(0, imageId.lastIndexOf("-")), imageId)) copies.delete(imageId);
  }
}

/** Echoes shown before the agent had a session belong to this one; those of another session go. */
function enterSession(tracking: EchoTracking, sessionId: string): void {
  for (const [sendId, shownIn] of tracking.shown) {
    if (shownIn === null) {
      tracking.shown.set(sendId, sessionId);
    } else if (shownIn !== sessionId) {
      tracking.hidden.add(sendId);
      tracking.shown.delete(sendId);
    }
  }
  if (tracking.sessionId === sessionId) return;
  tracking.sessionId = sessionId;
  forgetCopies(tracking.copies, (sendId) => !tracking.shown.has(sendId));
}

function withCopies(send: ChatSentPrompt, copies: ReadonlyMap<string, string>): ChatSentPrompt {
  const images: string[] = [];
  for (let copy = copies.get(sentImageId(send.sendId, 1)); copy !== undefined; copy = copies.get(sentImageId(send.sendId, images.length + 1))) {
    images.push(copy);
  }
  return images.length === 0 ? send : { ...send, images };
}

export interface ChatEchoScope {
  readonly nodeId: string;
  readonly vendor: TranscriptReadMessage["vendor"];
  readonly paneId: string;
}

/** The one echo store that listens to each send store; a new page connection brings a new one. */
const followers = new WeakMap<SendFeed, ChatEchoStore>();

const scopeKey = (scope: ChatEchoScope): string => JSON.stringify([scope.nodeId, scope.vendor, scope.paneId]);

/** Which sent prompts each agent's chat shows until they are received, kept while the chat is closed. */
export class ChatEchoStore {
  readonly #agents = new Map<string, { scope: ChatEchoScope; tracking: EchoTracking }>();
  readonly #onChange: () => void;
  #followed: SendFeed | null = null;
  #unfollow: () => void = () => undefined;

  public constructor(onChange: () => void = () => undefined) {
    this.#onChange = onChange;
  }

  /** The echoes to show, given the agent's sends that still wait for their receipt. */
  public pending(scope: ChatEchoScope, sentPrompts: readonly ChatSentPrompt[], sessionId: string | null): readonly ChatSentPrompt[] {
    const key = scopeKey(scope);
    const listed = new Set(sentPrompts.map((send) => send.sendId));
    let tracking = this.#agents.get(key)?.tracking;
    if (tracking === undefined) {
      tracking = { hidden: listed, shown: new Map(), copies: new Map(), sessionId: null };
      this.#agents.set(key, { scope, tracking });
    }
    if (sessionId !== null) enterSession(tracking, sessionId);
    const { hidden, shown, copies } = tracking;
    for (const sendId of shown.keys()) {
      if (!listed.has(sendId)) shown.delete(sendId);
    }
    const visible = sentPrompts.filter((send) => !hidden.has(send.sendId));
    for (const { sendId, images } of visible) {
      shown.set(sendId, shown.get(sendId) ?? sessionId);
      images?.forEach((url, index) => copies.set(sentImageId(sendId, index + 1), url));
    }
    this.#onChange();
    return visible.map((send) => withCopies(send, copies));
  }

  /** Ends each echo once its send settles, also while its chat is closed. The store that listened before ends. */
  public follow(sends: SendFeed): void {
    if (this.#followed === sends) return;
    const replaced = followers.get(sends);
    if (replaced !== undefined && replaced.#followed === sends) replaced.clear();
    followers.set(sends, this);
    this.#unfollow();
    this.#followed = sends;
    this.#unfollow = sends.subscribe(() => this.#endSettled(sends));
  }

  #endSettled(sends: SendFeed): void {
    for (const { tracking } of this.#agents.values()) {
      for (const sendId of tracking.shown.keys()) {
        const status = sends.get(sendId)?.status;
        if (status !== undefined && !SETTLED_STATUSES.has(status)) continue;
        tracking.shown.delete(sendId);
      }
      forgetCopies(tracking.copies, (sendId, imageId) => {
        const send = sends.get(sendId);
        // Past its time limit a send may still be named as waiting and taken back, pictures and all.
        return send === undefined
          || (send.status !== "not-received" && SETTLED_STATUSES.has(send.status) && send.pageImageIds?.includes(imageId) !== true);
      });
    }
    this.#onChange();
  }

  public hasPending(key: { nodeId: string; vendor: TranscriptReadMessage["vendor"]; sessionId: string }): boolean {
    return [...this.#agents.values()].some(({ scope, tracking }) =>
      scope.nodeId === key.nodeId && scope.vendor === key.vendor && tracking.sessionId === key.sessionId && tracking.shown.size > 0);
  }

  public copyOf(scope: ChatEchoScope, imageId: string): string | undefined {
    return this.#agents.get(scopeKey(scope))?.tracking.copies.get(imageId);
  }

  public releaseCopy(scope: ChatEchoScope, imageId: string): void {
    this.#agents.get(scopeKey(scope))?.tracking.copies.delete(imageId);
  }

  public removeSession(key: { nodeId: string; vendor: TranscriptReadMessage["vendor"]; sessionId: string }): void {
    for (const [id, { scope, tracking }] of this.#agents) {
      if (scope.nodeId === key.nodeId && scope.vendor === key.vendor && tracking.sessionId === key.sessionId) {
        this.#agents.delete(id);
      }
    }
    this.#onChange();
  }

  public syncPanes(liveNodes: ReadonlySet<string>, panes: readonly { nodeId: string; paneId: string }[]): void {
    for (const [id, { scope, tracking }] of this.#agents) {
      if (tracking.sessionId === null && liveNodes.has(scope.nodeId)
        && !panes.some((pane) => pane.nodeId === scope.nodeId && pane.paneId === scope.paneId)) {
        this.#agents.delete(id);
      }
    }
    this.#onChange();
  }

  public clear(): void {
    this.#unfollow();
    this.#unfollow = () => undefined;
    this.#followed = null;
    this.#agents.clear();
    this.#onChange();
  }
}
