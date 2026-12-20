import * as React from "react";

import { cn } from "../../../shared/ui/cn.ts";

// EmptyState: the "nothing here" message primitive (CAI-241). Two shapes:
// `inline` (a single muted line, dropped inside a list) and `panel` (centered
// block with optional icon + action, for an empty view body). ~14 sites.
function EmptyState({
  className,
  variant = "inline",
  message,
  icon,
  action,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & {
  variant?: "inline" | "panel";
  /** The empty message (string or node). Falls back to `children`. */
  message?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const body = message ?? children;

  if (variant === "inline") {
    return (
      <div
        data-slot="empty-state"
        className={cn("text-xs text-muted-foreground", className)}
        {...props}
      >
        {body}
      </div>
    );
  }

  return (
    <div
      data-slot="empty-state"
      className={cn(
        "flex flex-col items-center justify-center gap-2 px-6 py-8 text-center text-sm text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon}
      <div>{body}</div>
      {action}
    </div>
  );
}

export { EmptyState };
