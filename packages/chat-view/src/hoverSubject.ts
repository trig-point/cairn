import type { HoverContent, HoverKind } from "./HoverBox.tsx";

/** One lookup's answer, with its kind's words already chosen. */
export type HoverAnswer =
  | Readonly<{ outcome: "read"; readAt: string; reference?: string; content: (now: number) => HoverContent }>
  | Readonly<{ outcome: "refused"; problem: string; dropsFacts: boolean }>
  | Readonly<{ outcome: "offline" }>;

/** What one link stands for: facts to look up, or facts the page already holds. */
export type HoverSubject = Readonly<{ kind: HoverKind; reference: string }> &
  (Readonly<{ read: () => Promise<HoverAnswer>; live?: undefined }> | Readonly<{ live: HoverContent }>);
