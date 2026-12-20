import * as React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { cn } from "../../../shared/ui/cn.ts";

// CollapsibleSectionHeader : the chevron + optional icon + uppercase label +
// count disclosure button (CAI-245). Near-identical across the doc-reader
// BacklinksPane ("Linked from") and the markdown TableOfContents ("Contents").
// Swaps ChevronDown/ChevronRight on `open` (the icon-swap disclosure variant);
// for a rotating chevron use ChevronToggle. `count` renders the trailing
// `(N)` in muted; `icon` is an optional leading glyph after the chevron.
function CollapsibleSectionHeader({
  open,
  onToggle,
  label,
  count,
  icon,
  className,
  ...props
}: Omit<React.ComponentProps<"button">, "onToggle"> & {
  open: boolean;
  onToggle: () => void;
  label: React.ReactNode;
  count?: number;
  icon?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      data-slot="collapsible-section-header"
      className={cn(
        "flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground hover:text-foreground",
        className,
      )}
      {...props}
    >
      {open ? (
        <ChevronDown className="size-3" />
      ) : (
        <ChevronRight className="size-3" />
      )}
      {icon}
      {label}
      {count !== undefined && (
        <span className="text-muted-foreground/60">({count})</span>
      )}
    </button>
  );
}

export { CollapsibleSectionHeader };
