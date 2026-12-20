import type { ComponentProps } from "react";
import { ContextMenu as ContextMenuPrimitive } from "radix-ui";

/**
 * Right-click menus over radix-ui. Each surface brings its own classes, because the corpus and the
 * app chrome theme from different tokens, and the corpus also portals into its own themed root.
 */
export function ContextMenu(props: ComponentProps<typeof ContextMenuPrimitive.Root>): React.JSX.Element {
  return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />;
}

export function ContextMenuTrigger(
  props: ComponentProps<typeof ContextMenuPrimitive.Trigger>,
): React.JSX.Element {
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />;
}

export function ContextMenuContent({
  container,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.Content> & {
  readonly container?: HTMLElement | undefined;
}): React.JSX.Element {
  return (
    <ContextMenuPrimitive.Portal data-slot="context-menu-portal" container={container}>
      <ContextMenuPrimitive.Content data-slot="context-menu-content" {...props} />
    </ContextMenuPrimitive.Portal>
  );
}

export function ContextMenuItem(props: ComponentProps<typeof ContextMenuPrimitive.Item>): React.JSX.Element {
  return <ContextMenuPrimitive.Item data-slot="context-menu-item" {...props} />;
}

export function ContextMenuSeparator(
  props: ComponentProps<typeof ContextMenuPrimitive.Separator>,
): React.JSX.Element {
  return <ContextMenuPrimitive.Separator data-slot="context-menu-separator" {...props} />;
}

export function ContextMenuLabel(props: ComponentProps<typeof ContextMenuPrimitive.Label>): React.JSX.Element {
  return <ContextMenuPrimitive.Label data-slot="context-menu-label" {...props} />;
}

export const ContextMenuSub = ContextMenuPrimitive.Sub;
export const ContextMenuSubTrigger = ContextMenuPrimitive.SubTrigger;
export const ContextMenuSubContent = ContextMenuPrimitive.SubContent;
export const ContextMenuPortal = ContextMenuPrimitive.Portal;
