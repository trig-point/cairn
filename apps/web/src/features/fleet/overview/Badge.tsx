import type { ComponentProps } from "react";
import { cva } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

const badgeVariants = cva(
  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius)] border border-border bg-surface px-2 text-step--1",
);

/** A small framed label that displays a value; it is not a control. */
export function Badge({ className, ...props }: ComponentProps<"span">): React.JSX.Element {
  return <span data-slot="badge" className={cn(badgeVariants({ className }))} {...props} />;
}
