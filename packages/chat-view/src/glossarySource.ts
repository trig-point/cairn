/**
 * `answered`: the host replied; `definition` is absent when it has none. `unsupported`: the host has no glossary route.
 * `failed`: no usable answer (never sent, deadline, disconnect, refusal, or an undecodable reply), so a later hover retries.
 */
export type GlossaryAnswer =
  | Readonly<{ kind: "answered"; definition?: string | undefined; learnMoreUrl: string; learnMoreLabel: string }>
  | Readonly<{ kind: "unsupported" | "failed" }>;

/** The clock the deadline and the hover delay run on; tests pass one they step by hand. */
export interface GlossaryClock {
  readonly now: () => number;
  /** Runs `callback` after `delayMs` and returns a function that cancels it. */
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
}

export interface GlossarySource {
  readonly clock: GlossaryClock;
  /** The settled answer for this term in this context, without a request; undefined when none is kept. */
  readonly cached: (term: string, context: string) => GlossaryAnswer | undefined;
  /** Asks the host; a second ask for the same pair while one is pending shares it. Never rejects. */
  readonly define: (term: string, context: string) => Promise<GlossaryAnswer>;
}
