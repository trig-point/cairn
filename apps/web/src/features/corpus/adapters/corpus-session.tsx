import {
	createContext,
	useContext,
	useMemo,
	useSyncExternalStore,
	type ReactNode,
} from "react";

import { NavStoreProvider, createNavStore } from "./nav-context.tsx";
import { ShellProvider } from "./shell-context.tsx";
import { CorpusStoreProvider } from "./store.ts";

/*
 * Mounted above the router so leaving /corpus does not reset state: the reader stack,
 * the list's own navigation state and the body index outlive the route, and the
 * runtime keeps one consumer for the whole authenticated session.
 */

export interface CorpusRouteSearch {
	readonly nodeId: string | undefined;
	readonly relativePath: string | undefined;
}

interface CorpusSessionStore {
	getSearch: () => CorpusRouteSearch;
	subscribe: (listener: () => void) => () => void;
	rememberSearch: (search: CorpusRouteSearch) => void;
}

const forgottenSearch: CorpusRouteSearch = { nodeId: undefined, relativePath: undefined };

function createCorpusSessionStore(): CorpusSessionStore {
	let rememberedSearch = forgottenSearch;
	const listeners = new Set<() => void>();
	return {
		getSearch: () => rememberedSearch,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		rememberSearch: (nextSearch) => {
			if (
				nextSearch.nodeId === rememberedSearch.nodeId
				&& nextSearch.relativePath === rememberedSearch.relativePath
			) return;
			rememberedSearch = nextSearch;
			for (const listener of listeners) listener();
		},
	};
}

/** The shell renders outside this provider in Storybook, where there is nothing to remember. */
const noCorpusSession: CorpusSessionStore = {
	getSearch: () => forgottenSearch,
	subscribe: () => () => undefined,
	rememberSearch: () => undefined,
};

const CorpusSessionContext = createContext<CorpusSessionStore>(noCorpusSession);

export function CorpusSessionProvider({ children }: { children: ReactNode }): React.JSX.Element {
	const sessionStore = useMemo(() => createCorpusSessionStore(), []);
	const navStore = useMemo(() => createNavStore(), []);
	return (
		<CorpusSessionContext.Provider value={sessionStore}>
			<CorpusStoreProvider>
				<NavStoreProvider store={navStore}>
					<ShellProvider>{children}</ShellProvider>
				</NavStoreProvider>
			</CorpusStoreProvider>
		</CorpusSessionContext.Provider>
	);
}

export function useRememberCorpusSearch(): (search: CorpusRouteSearch) => void {
	return useContext(CorpusSessionContext).rememberSearch;
}

export function useRememberedCorpusSearch(): CorpusRouteSearch {
	const sessionStore = useContext(CorpusSessionContext);
	return useSyncExternalStore(
		sessionStore.subscribe,
		sessionStore.getSearch,
		sessionStore.getSearch,
	);
}
