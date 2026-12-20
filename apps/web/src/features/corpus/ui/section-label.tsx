import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

// SectionLabel : the tiny uppercase tracked label above panels/sections
// (CAI-241). Named by all four inventory readers; ~21 sites. Two tones: the
// dedicated `--section-label` token vs a muted fallback.
const sectionLabelVariants = cva(
  "text-[10px] font-medium uppercase tracking-wider",
  {
    variants: {
      tone: {
        "section-label": "text-section-label",
        muted: "text-muted-foreground/70",
      },
    },
    defaultVariants: {
      tone: "section-label",
    },
  },
);

function SectionLabel({
  className,
  tone,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof sectionLabelVariants> & {
    /** Render as the single child element (e.g. an <h3>) to keep semantics. */
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "span";
  return (
    <Comp
      data-slot="section-label"
      className={cn(sectionLabelVariants({ tone, className }))}
      {...props}
    />
  );
}

export { SectionLabel };
