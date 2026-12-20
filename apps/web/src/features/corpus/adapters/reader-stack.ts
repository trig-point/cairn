import type { ViewId } from "./views.ts";
import type { ReaderTab } from "./shell-types.ts";

/**
 * Back walks this stack, so opening pushes onto it rather than resetting it.
 * `replace` swaps the top, which is how rail browsing stays depth-1.
 */
export function tabsWithReaderOpened(
	tabs: readonly ReaderTab[],
	activeTabIndex: number,
	path: string,
	options: { returnView?: ViewId; replace?: boolean } | undefined,
	view: ViewId,
): ReaderTab[] {
	const activeTab = tabs[activeTabIndex];
	if (activeTab === undefined || activeTab.content.kind !== "doc") {
		return [{ id: `tab-${Date.now()}`, content: { kind: "doc", path, backStack: [path] }, origin: options?.returnView ?? view }];
	}
	const currentStack = activeTab.content.backStack;
	if (currentStack[currentStack.length - 1] === path) return [...tabs];
	const nextTabs = tabs.slice();
	nextTabs[activeTabIndex] = {
		...activeTab,
		content: {
			kind: "doc",
			path,
			backStack: options?.replace ? [...currentStack.slice(0, -1), path] : [...currentStack, path],
		},
	};
	return nextTabs;
}

/** Pop one entry. An emptied stack leaves the reader closed, so the list renders. */
export function tabsWithReaderPopped(tabs: readonly ReaderTab[], activeTabIndex: number): ReaderTab[] {
	const activeTab = tabs[activeTabIndex];
	if (activeTab === undefined || activeTab.content.kind !== "doc") return [...tabs];
	const poppedStack = activeTab.content.backStack.slice(0, -1);
	const nextTabs = tabs.slice();
	nextTabs[activeTabIndex] = {
		...activeTab,
		content: {
			kind: "doc",
			path: poppedStack[poppedStack.length - 1] ?? activeTab.content.path,
			backStack: poppedStack,
		},
	};
	return nextTabs;
}

/** The top of the stack, not the tab's path: an empty stack means the list. */
export function readerPathFromTabs(tabs: readonly ReaderTab[], activeTabIndex: number): string | null {
	const activeContent = tabs[activeTabIndex]?.content;
	if (activeContent?.kind !== "doc") return null;
	return activeContent.backStack[activeContent.backStack.length - 1] ?? null;
}

/** Close one tab. With no tabs left the reader is closed, so the list renders. */
export function tabsWithTabClosed(tabs: readonly ReaderTab[], closedIndex: number): ReaderTab[] {
	return tabs.filter((_tab, tabIndex) => tabIndex !== closedIndex);
}

/**
 * Where focus lands after a close. Closing the active tab selects its neighbour so a
 * document stays open; the desktop picks the most recently active, which this adapter
 * has no record of, so it takes the last remaining tab as that fallback does.
 */
export function activeIndexAfterClose(
	tabs: readonly ReaderTab[],
	closedIndex: number,
	activeTabIndex: number,
): number {
	const remaining = tabs.length - 1;
	if (remaining <= 0) return 0;
	if (closedIndex === activeTabIndex) return remaining - 1;
	if (closedIndex < activeTabIndex) return activeTabIndex - 1;
	return activeTabIndex;
}

/** Where focus lands when a blank tab is added: on the new tab, so the user sees the list. */
export function activeIndexAfterBlankTab(tabs: readonly ReaderTab[]): number {
	return tabs.length;
}

/** A blank tab appended and focused, so the user lands on the list. */
export function tabsWithBlankTab(tabs: readonly ReaderTab[], view: ViewId): ReaderTab[] {
	return [...tabs, { id: `tab-${Date.now()}`, content: { kind: "doc", path: "", backStack: [] }, origin: view }];
}
