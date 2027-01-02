import * as React from "react";

import {
	ContextMenu,
	ContextMenuContent as SharedContextMenuContent,
	ContextMenuItem as SharedContextMenuItem,
	ContextMenuLabel as SharedContextMenuLabel,
	ContextMenuSeparator as SharedContextMenuSeparator,
	ContextMenuTrigger,
} from "../components/ContextMenu.tsx";
import {cn} from "./cn.ts";
import {usePortalContainer} from "./portal-container.tsx";

function ContextMenuContent({
	className,
	...props
}: React.ComponentProps<typeof SharedContextMenuContent>) {
	return (
		<SharedContextMenuContent
			container={usePortalContainer()}
			className={cn(
				"z-(--z-dropdown) min-w-[10rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
				className,
			)}
			{...props}
		/>
	);
}

function ContextMenuItem({
	className,
	inset,
	...props
}: React.ComponentProps<typeof SharedContextMenuItem> & {inset?: boolean}) {
	return (
		<SharedContextMenuItem
			className={cn(
				"relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none transition-colors focus:bg-muted focus:text-foreground data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0",
				inset && "pl-8",
				className,
			)}
			{...props}
		/>
	);
}

function ContextMenuSeparator({
	className,
	...props
}: React.ComponentProps<typeof SharedContextMenuSeparator>) {
	return <SharedContextMenuSeparator className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
}

function ContextMenuLabel({
	className,
	inset,
	...props
}: React.ComponentProps<typeof SharedContextMenuLabel> & {inset?: boolean}) {
	return (
		<SharedContextMenuLabel
			className={cn(
				"px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70",
				inset && "pl-8",
				className,
			)}
			{...props}
		/>
	);
}

export {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuSeparator,
	ContextMenuTrigger,
};
