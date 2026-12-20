import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../../../shared/ui/cn.ts";

// IconButton: the compact icon-only action (CAI-243). The square
// `inline-flex items-center justify-center rounded` muted button with a
// hover:bg-muted swap, used for tab close/new, row remove, refresh, clear, etc.
// Distinct from the shadcn `Button` (whose `icon` size is the full size-9 form
// control); this is the dense in-row affordance. `asChild` for an <a>.
const iconButtonVariants = cva(
  "inline-flex shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none",
  {
    variants: {
      size: {
        sm: "size-4",
        md: "size-6",
      },
    },
    defaultVariants: {
      size: "md",
    },
  },
);

function IconButton({
  className,
  size,
  asChild = false,
  type,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof iconButtonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      data-slot="icon-button"
      // Only a real <button> takes a type; a Slot child supplies its own element.
      type={asChild ? undefined : (type ?? "button")}
      className={cn(iconButtonVariants({ size, className }))}
      {...props}
    />
  );
}

export { IconButton };
