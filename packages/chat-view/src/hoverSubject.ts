import type { HoverContent, HoverKind } from "./HoverBox.tsx";

/** One lookup's answer, with its kind's words already chosen. */
export type HoverAnswer =
  | Readonly<{ outcome: "read"; readAt: string; reference?: string; content: (now: number) => HoverContent }>
  | Readonly<{ outcome: "refused"; problem: string; dropsFacts: boolean }>
  | Readonly<{ outcome: "offline" }>;

/** What one link stands for. */
export interface HoverSubject {
  readonly kind: HoverKind;
  readonly reference: string;
  readonly read: () => Promise<HoverAnswer>;
}
