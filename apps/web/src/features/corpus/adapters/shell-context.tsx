import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { ViewId } from "./views.ts";
import type { ReaderTab, TabKind } from "./shell-types.ts";
import {
	activeIndexAfterBlankTab,
	activeIndexAfterClose,
	readerPathFromTabs,
	tabsWithBlankTab,
	tabsWithReaderOpened,
	tabsWithReaderPopped,
} from "./reader-stack.ts";

interface LauncherSession {
	key: number;
	cwd: string;
	prompt: string;
}
export type { ReaderTab, TabKind } from "./shell-types.ts";
export interface ShellApi {
	view: ViewId;
	setView: (view: ViewId) => void;
	session: LauncherSession | null;
	requestLaunch: (cwd: string, prompt: string) => void;
	resetSession: () => void;
	launchInFlight: boolean;
	journalOpen: boolean;
	openJournal: () => void;
	closeJournal: () => void;
	onboardingOpen: boolean;
	openOnboarding: () => void;
	closeOnboarding: () => void;
	paletteOpen: boolean;
	openPalette: () => void;
	closePalette: () => void;
	aidbStatusFilter: "all" | "pipeline" | "promoted" | "library" | "unclassified";
	setAidbStatusFilter: (filter: ShellApi["aidbStatusFilter"]) => void;
	ticketSheetKey: string | null;
	openTicketSheet: (key: string) => void;
	closeTicketSheet: () => void;
	focusTopicSlug: string | null;
	focusTopic: (slug: string | null) => void;
	graphCenterRequest: string | null;
	requestGraphCenter: (nodeId: string | null) => void;
	tabs: ReaderTab[];
	activeTabIndex: number;
	openTab: (content: TabKind, options?: { newTab?: boolean; origin?: ViewId }) => void;
	openBlankTab: () => void;
	setActiveTab: (index: number) => void;
	closeTab: (index: number) => void;
	tabBack: () => void;
	readerDocPath: string | null;
	readerDepth: number;
	openReader: (path: string, options?: { returnView?: ViewId; replace?: boolean }) => void;
	readerBack: () => void;
	closeReader: () => void;
}
const ShellContext = createContext<ShellApi | null>(null);

export function ShellProvider({ children, initialPath }: { children: ReactNode; initialPath?: string }): React.JSX.Element {
	const [view, setView] = useState<ViewId>("aidb");
	const [session, setSession] = useState<LauncherSession | null>(null);
	const [launchInFlight, setLaunchInFlight] = useState(false);
	const [journalOpen, setJournalOpen] = useState(false);
	const [onboardingOpen, setOnboardingOpen] = useState(false);
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [aidbStatusFilter, setAidbStatusFilter] = useState<ShellApi["aidbStatusFilter"]>("all");
	const [ticketSheetKey, setTicketSheetKey] = useState<string | null>(null);
	const [focusTopicSlug, setFocusTopicSlug] = useState<string | null>(null);
	const [graphCenterRequest, setGraphCenterRequest] = useState<string | null>(null);
	const [tabs, setTabs] = useState<ReaderTab[]>(() =>
		initialPath === undefined ? [] : tabsWithReaderOpened([], 0, initialPath, undefined, "aidb"));
	const [activeTabIndex, setActiveTabIndex] = useState(0);
	const openTab = useCallback(
		(content: TabKind, options?: { newTab?: boolean; origin?: ViewId }) => {
			setTabs((currentTabs) =>
				options?.newTab
					? [...currentTabs, { id: `tab-${Date.now()}`, content, origin: options.origin ?? view }]
					: currentTabs.length === 0
						? [{ id: `tab-${Date.now()}`, content, origin: options?.origin ?? view }]
						: currentTabs.map((tab, tabIndex) => (tabIndex === activeTabIndex ? { ...tab, content } : tab)),
			);
		},
		[activeTabIndex, view],
	);
	const openReader = useCallback(
		(path: string, options?: { returnView?: ViewId; replace?: boolean }) => {
			setTabs((currentTabs) => tabsWithReaderOpened(currentTabs, activeTabIndex, path, options, view));
		},
		[activeTabIndex, view],
	);
	const readerBack = useCallback(() => {
		setTabs((currentTabs) => tabsWithReaderPopped(currentTabs, activeTabIndex));
	}, [activeTabIndex]);
	const shellApi = useMemo<ShellApi>(
		() => ({
			view,
			setView,
			session,
			requestLaunch: (cwd, prompt) => {
				setLaunchInFlight(true);
				setSession({ key: Date.now(), cwd, prompt });
				setLaunchInFlight(false);
			},
			resetSession: () => setSession(null),
			launchInFlight,
			journalOpen,
			openJournal: () => setJournalOpen(true),
			closeJournal: () => setJournalOpen(false),
			onboardingOpen,
			openOnboarding: () => setOnboardingOpen(true),
			closeOnboarding: () => setOnboardingOpen(false),
			paletteOpen,
			openPalette: () => setPaletteOpen(true),
			closePalette: () => setPaletteOpen(false),
			aidbStatusFilter,
			setAidbStatusFilter,
			ticketSheetKey,
			openTicketSheet: setTicketSheetKey,
			closeTicketSheet: () => setTicketSheetKey(null),
			focusTopicSlug,
			focusTopic: setFocusTopicSlug,
			graphCenterRequest,
			requestGraphCenter: setGraphCenterRequest,
			tabs,
			activeTabIndex,
			openTab,
			openBlankTab: () => {
				setTabs((currentTabs) => {
					setActiveTabIndex(activeIndexAfterBlankTab(currentTabs));
					return tabsWithBlankTab(currentTabs, view);
				});
			},
			setActiveTab: setActiveTabIndex,
			closeTab: (index) => {
				setTabs((currentTabs) => {
					if (index < 0 || index >= currentTabs.length) return currentTabs;
					setActiveTabIndex(activeIndexAfterClose(currentTabs, index, activeTabIndex));
					return currentTabs.filter((_closedTab, tabIndex) => tabIndex !== index);
				});
			},
			tabBack: () => undefined,
			readerDocPath: readerPathFromTabs(tabs, activeTabIndex),
			readerDepth: tabs[activeTabIndex]?.content.kind === "doc" ? tabs[activeTabIndex].content.backStack.length : 0,
			openReader,
			readerBack,
			closeReader: () => setTabs((currentTabs) => currentTabs.filter((_closedTab, tabIndex) => tabIndex !== activeTabIndex)),
		}),
		[
			activeTabIndex,
			aidbStatusFilter,
			focusTopicSlug,
			graphCenterRequest,
			journalOpen,
			launchInFlight,
			onboardingOpen,
			openReader,
			openTab,
			readerBack,
			paletteOpen,
			session,
			tabs,
			ticketSheetKey,
			view,
		],
	);
	return <ShellContext.Provider value={shellApi}>{children}</ShellContext.Provider>;
}
export function useShell(): ShellApi {
	const shellApi = useContext(ShellContext);
	if (!shellApi) throw new Error("useShell must be used within ShellProvider");
	return shellApi;
}
