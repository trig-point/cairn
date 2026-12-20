import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { StatusFilter, SuffixFilter } from "../filters.ts";
import type { ViewId } from "./views.ts";
export interface AidbNavState {
	search: string;
	suffixFilter: SuffixFilter;
	tagFilter: string;
	statusFilter: StatusFilter;
	focusedIndex: number | null;
	detailPath: string | null;
	scrollTop: number;
}
interface GraphNavState {
	selectedNodeId: string | null;
}
interface TicketsNavState {
	search: string;
}
interface TopicsNavState {
	selectedSlug: string | null;
}
interface NavEntryState {
	view: ViewId;
	aidb: AidbNavState;
	graph: GraphNavState;
	tickets: TicketsNavState;
	topics: TopicsNavState;
}
/*
 * The desktop keys navigation state by workspace tab, so its call sites read
 * entries[activeId]. The web browser is one tab, so this keeps the same shape
 * with a single entry rather than rewriting those call sites.
 */
export interface NavStoreState extends NavEntryState {
	entries: Record<string, NavEntryState>;
	activeId: string;
}
export interface NavStore {
	getState: () => NavStoreState;
	subscribe: (listener: () => void) => () => void;
	patchAidb: (partial: Partial<AidbNavState>) => void;
	patchGraph: (partial: Partial<GraphNavState>) => void;
	patchTickets: (partial: Partial<TicketsNavState>) => void;
	patchTopics: (partial: Partial<TopicsNavState>) => void;
}
const ACTIVE_ENTRY_ID = "corpus";
const defaultEntry: NavEntryState = {
	view: "aidb",
	aidb: {
		search: "",
		suffixFilter: "all",
		tagFilter: "",
		statusFilter: "all",
		focusedIndex: null,
		detailPath: null,
		scrollTop: 0,
	},
	graph: { selectedNodeId: null },
	tickets: { search: "" },
	topics: { selectedSlug: null },
};
function withEntry(entry: NavEntryState): NavStoreState {
	return { ...entry, entries: { [ACTIVE_ENTRY_ID]: entry }, activeId: ACTIVE_ENTRY_ID };
}
const NavContext = createContext<NavStore | null>(null);
export function NavStoreProvider({ store, children }: { store: NavStore; children: ReactNode }): React.JSX.Element {
	return <NavContext.Provider value={store}>{children}</NavContext.Provider>;
}
export function useNavStoreApi(): NavStore {
	const store = useContext(NavContext);
	if (!store) throw new Error("useNavStoreApi must be used within NavStoreProvider");
	return store;
}
export function useNav<TValue>(selector: (state: NavStoreState) => TValue): TValue {
	const store = useNavStoreApi();
	const readSelected = useCallback(() => selector(store.getState()), [selector, store]);
	return useSyncExternalStore(store.subscribe, readSelected, readSelected);
}
export function useAidbNav(): AidbNavState {
	return useNav((state) => state.aidb);
}
export function usePatchAidb(): (partial: Partial<AidbNavState>) => void {
	return useNavStoreApi().patchAidb;
}
export function createNavStore(): NavStore {
	let entry = defaultEntry;
	let state = withEntry(entry);
	const listeners = new Set<() => void>();
	const commit = (nextEntry: NavEntryState): void => {
		entry = nextEntry;
		state = withEntry(entry);
		for (const listener of listeners) listener();
	};
	return {
		getState: () => state,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		patchAidb: (partial) => commit({ ...entry, aidb: { ...entry.aidb, ...partial } }),
		patchGraph: (partial) => commit({ ...entry, graph: { ...entry.graph, ...partial } }),
		patchTickets: (partial) => commit({ ...entry, tickets: { ...entry.tickets, ...partial } }),
		patchTopics: (partial) => commit({ ...entry, topics: { ...entry.topics, ...partial } }),
	};
}
