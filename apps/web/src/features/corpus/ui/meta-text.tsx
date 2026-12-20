import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

// MetaText : the shrunk mono uppercase trailing meta label (CAI-245). The
// `font-mono … uppercase tracking-wide(r) text-muted-foreground` idiom carried
// doc suffixes (`.handoff`, `.adr`) and similar trailing metadata across the
// tickets, doc-reader, doc-detail, and doc-row surfaces. `size` covers the
// 9px/10px + tracking pairings observed; `tone` the full vs /70 muted.
const metaTextVariants = cva("shrink-0 font-mono uppercase", {
  variants: {
    size: {
      xs: "text-[9px] tracking-wider",
      sm: "text-[10px] tracking-wide",
      md: "text-[10px] tracking-wider",
    },
    tone: {
      muted: "text-muted-foreground",
      subtle: "text-muted-foreground/70",
    },
  },
  defaultVariants: {
    size: "md",
    tone: "muted",
  },
});

function MetaText({
  className,
  size,
  tone,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof metaTextVariants>) {
  return (
    <span
      data-slot="meta-text"
      className={cn(metaTextVariants({ size, tone, className }))}
      {...props}
    />
  );
}

export { MetaText };
