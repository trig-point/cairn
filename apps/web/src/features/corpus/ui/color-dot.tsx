import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

// ColorDot: the per-topic color indicator (CAI-245). A `rounded-full` swatch
// that is filled when a `color` (a resolved CSS color, e.g. via topicColorVar)
// is given and a hollow muted ring otherwise: the hint that the color is
// settable. Distinct from StatusDot (semantic token tones); ColorDot carries an
// arbitrary domain color + the filled/hollow distinction.
const colorDotVariants = cva("shrink-0 rounded-full", {
  variants: {
    size: {
      xs: "size-2",
      sm: "size-2.5",
      md: "size-3.5",
      lg: "size-5",
    },
  },
  defaultVariants: {
    size: "xs",
  },
});

function ColorDot({
  color,
  size,
  className,
  style,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof colorDotVariants> & {
    /** A resolved CSS color; when absent the dot renders as a hollow ring. */
    color?: string | null | undefined;
  }) {
  return (
    <span
      aria-hidden
      data-slot="color-dot"
      className={cn(
        colorDotVariants({ size }),
        !color && "border border-muted-foreground/40",
        className,
      )}
      style={color ? { backgroundColor: color, ...style } : style}
      {...props}
    />
  );
}

export { ColorDot };
