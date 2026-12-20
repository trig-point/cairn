import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

// StatusBadge: the convergent pill primitive (CAI-241). Absorbs the ~15 ad-hoc
// `rounded-full border … px-2 py-0.5 text-[10px]` chip variants scattered across
// the feature views (modality/expires/score/tag/source/bucket/status/role chips).
// Tone drives border+bg+text off the status tokens; the optional leading dot
// inherits `currentColor` so it always matches the tone.
const statusBadgeVariants = cva(
  "inline-flex shrink-0 items-center border font-medium",
  {
    variants: {
      shape: {
        full: "rounded-full",
        rounded: "rounded",
      },
      tone: {
        neutral: "border-border bg-surface-sunken/50 text-muted-foreground",
        muted: "border-border text-muted-foreground",
        success: "border-success/30 bg-success/15 text-success",
        warn: "border-warn/30 bg-warn/10 text-warn",
        destructive: "border-destructive/30 bg-destructive/10 text-destructive",
        accent: "border-accent/30 bg-accent/10 text-accent",
      },
      size: {
        sm: "gap-1 px-2 py-0.5 text-[10px]",
        md: "gap-1.5 px-2.5 py-0.5 text-xs",
      },
      uppercase: { true: "uppercase tracking-wide", false: "" },
      mono: { true: "font-mono", false: "" },
    },
    defaultVariants: {
      shape: "full",
      tone: "neutral",
      size: "sm",
      uppercase: false,
      mono: false,
    },
  },
);

function StatusBadge({
  className,
  shape,
  tone,
  size,
  uppercase,
  mono,
  dot = false,
  children,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof statusBadgeVariants> & {
    /** Render a leading status dot in the current tone color. */
    dot?: boolean;
  }) {
  return (
    <span
      data-slot="status-badge"
      className={cn(
        statusBadgeVariants({ shape, tone, size, uppercase, mono, className }),
      )}
      {...props}
    >
      {dot ? (
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full bg-current"
        />
      ) : null}
      {children}
    </span>
  );
}

export { StatusBadge };
