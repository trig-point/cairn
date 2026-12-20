import {
	createContext,
	createElement,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useSyncExternalStore,
	type ReactNode,
} from "react";
import type { ParsedDoc, ParsedTopic } from "../core/index.ts";
import { useCorpusListing, useCorpusTransport, type CorpusStateStore } from "../state.ts";
import type { AuditEntry } from "./status-audit.ts";
import type { ActionId, DocRowPrimaryAction, KeyCombo, NewTabGesture } from "./keybind-actions.ts";
import { DEFAULT_NEW_TAB_GESTURE } from "./keybind-actions.ts";
import { PEEK_RAIL_TITLE_THRESHOLD } from "./peek-rail.tsx";
import type { StatusMap } from "./status-store.ts";
import { mapCorpusListingEntry, sameParsedDocuments } from "./store-mapping.ts";
import { CorpusAdapterRuntime, CorpusHostSelection } from "./store-runtime.ts";

/** The desktop's ticket-summary cache. The web has no Jira source, so it stays null. */
interface CorpusTicketCache {
	jira: { key: string; summary: string }[];
	referencedJira: { key: string; summary: string }[];
	topicJira?: { key: string; summary: string }[] | undefined;
}

interface CorpusStoreSettings {
	projectMap: Record<string, { repo: string; jiraProject: string; localPath: string }>;
	jiraBaseUrl: string;
	statuses: StatusMap;
	jiraMirror: Record<string, never>;
	statusAuditLog: AuditEntry[];
	keyBindings: Partial<Record<ActionId, KeyCombo>>;
	docRowPrimaryAction: DocRowPrimaryAction;
	newTabGesture: NewTabGesture;
	peekRailWidth: number;
	peekRailLastOpenWidth: number;
	ticketCache: CorpusTicketCache | null;
}

export interface CorpusStoreState {
	aidbDocs: ParsedDoc[];
	aidbBodies: Map<string, string>;
	/** Body keys whose read settled without a body; any other missing body is still loading. */
	aidbUnreadableBodies: ReadonlySet<string>;
	/** Body keys shown from before an invalidate whose re-read failed. */
	aidbUnconfirmedBodies: ReadonlySet<string>;
	aidbRoot: string | null;
	aidbReady: boolean;
	settings: CorpusStoreSettings;
	topics: ParsedTopic[];
	ready: boolean;
	updateStatus: (...argumentsList: unknown[]) => Promise<void>;
	clearStatus: (...argumentsList: unknown[]) => Promise<void>;
	refreshAidb: () => Promise<void>;
	refreshMirrorFor: () => Promise<void>;
	updateSettings: (...argumentsList: unknown[]) => Promise<void>;
	usePatchAidb: (partial: Partial<CorpusStoreState>) => void;
}

/*
 * The rail is what the desktop widens to keep the document list visible while a
 * document is open, so the web defaults it past the title threshold rather than to
 * the 52px dots-only width. The collapse toggle still works from here.
 */
const DEFAULT_CORPUS_SETTINGS: CorpusStoreSettings = {
	projectMap: {},
	jiraBaseUrl: "",
	statuses: {},
	jiraMirror: {},
	statusAuditLog: [],
	keyBindings: {},
	docRowPrimaryAction: "reader",
	newTabGesture: DEFAULT_NEW_TAB_GESTURE,
	peekRailWidth: PEEK_RAIL_TITLE_THRESHOLD,
	peekRailLastOpenWidth: PEEK_RAIL_TITLE_THRESHOLD,
	ticketCache: null,
};

const runtimes = new WeakMap<CorpusStateStore, CorpusAdapterRuntime>();
const hostSelections = new WeakMap<CorpusStateStore, CorpusHostSelection>();

interface CorpusStoreApi {
	getState(): CorpusStoreState;
	subscribe(listener: () => void): () => void;
}

class CorpusAdapterStore implements CorpusStoreApi {
	#state: CorpusStoreState;
	readonly #listeners = new Set<() => void>();

	public constructor(state: CorpusStoreState) {
		this.#state = state;
	}

	public getState(): CorpusStoreState {
		return this.#state;
	}

	public update(state: CorpusStoreState): void {
		this.#state = state;
	}

	public publish(): void {
		for (const listener of this.#listeners) listener();
	}

	public subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
}

const CorpusStoreContext = createContext<CorpusStoreApi | null>(null);

const updateStatus = (): Promise<void> => Promise.resolve(undefined);
const clearStatus = (): Promise<void> => Promise.resolve(undefined);
const refreshMirrorFor = (): Promise<void> => Promise.resolve(undefined);
const updateSettings = (): Promise<void> => Promise.resolve(undefined);
const patchStore = (): void => undefined;

function runtimeFor(store: CorpusStateStore): CorpusAdapterRuntime {
	const existing = runtimes.get(store);
	if (existing !== undefined) return existing;
	const runtime = new CorpusAdapterRuntime(store);
	runtimes.set(store, runtime);
	return runtime;
}

function hostSelectionFor(store: CorpusStateStore): CorpusHostSelection {
	const existing = hostSelections.get(store);
	if (existing !== undefined) return existing;
	const selection = new CorpusHostSelection();
	hostSelections.set(store, selection);
	return selection;
}

export function CorpusStoreProvider({children}: {children: ReactNode}): React.JSX.Element {
	const transport = useCorpusTransport();
	const runtime = useMemo(() => runtimeFor(transport.store), [transport.store]);
	const hostSelection = useMemo(() => hostSelectionFor(transport.store), [transport.store]);
	const clears = useSyncExternalStore(
		(listener) => transport.store.subscribe(listener),
		() => transport.store.clears,
		() => transport.store.clears,
	);
	const selectedHostNodeId = hostSelection.update(transport.hostNodeId, clears);
	const listingState = useCorpusListing(selectedHostNodeId);
	useEffect(() => {
		runtime.acquire();
		return () => runtime.release();
	}, [runtime]);
	useEffect(() => {
		runtime.configure(selectedHostNodeId, transport.readDocument, transport.cancelDocument);
		if (listingState?.kind === "listing") runtime.enqueueListing(listingState.entries);
		if (listingState?.kind === "no-corpus") runtime.forgetBodies();
	}, [listingState, runtime, selectedHostNodeId, transport.cancelDocument, transport.readDocument]);
	// Subscribe to the map itself: it is a new reference per body arrival and stable
	// between them, so consumers that memoise on it rebuild exactly when they should.
	const aidbBodies = useSyncExternalStore(
		(listener) => runtime.subscribe(listener),
		() => runtime.bodies,
		() => runtime.bodies,
	);
	const aidbUnreadableBodies = useSyncExternalStore(
		(listener) => runtime.subscribe(listener),
		() => runtime.unreadable,
		() => runtime.unreadable,
	);
	const aidbUnconfirmedBodies = useSyncExternalStore(
		(listener) => runtime.subscribe(listener),
		() => runtime.unconfirmed,
		() => runtime.unconfirmed,
	);
	const retainedDocuments = useRef<ParsedDoc[]>([]);
	const retainedHostNodeId = useRef(selectedHostNodeId);
	const retainedClears = useRef(clears);
	// Rows kept for one host never show for another, nor after a clear or a no-corpus answer.
	if (
		retainedHostNodeId.current !== selectedHostNodeId
		|| retainedClears.current !== clears
		|| listingState?.kind === "no-corpus"
	) {
		retainedHostNodeId.current = selectedHostNodeId;
		retainedClears.current = clears;
		retainedDocuments.current = [];
	}
	const documents = useMemo(() => {
		if (listingState?.kind !== "listing") return retainedDocuments.current;
		const mappedDocuments = listingState.entries.map(mapCorpusListingEntry);
		if (
			listingState.phase !== "terminal" &&
			mappedDocuments.length < retainedDocuments.current.length
		) {
			return retainedDocuments.current;
		}
		// A refreshed listing that changed nothing keeps the old array, so the body index
		// keyed on it survives a return to the corpus (CAI-2137).
		if (sameParsedDocuments(retainedDocuments.current, mappedDocuments)) return retainedDocuments.current;
		retainedDocuments.current = mappedDocuments;
		return mappedDocuments;
	}, [listingState]);
	const refreshAidb = useCallback(() => {
		if (transport.hostNodeId !== undefined) transport.requestListing?.(transport.hostNodeId);
		return Promise.resolve(undefined);
	}, [transport]);
	const storeState = useMemo<CorpusStoreState>(
		() => ({
			aidbDocs: documents,
			aidbBodies,
			aidbUnreadableBodies,
			aidbUnconfirmedBodies,
			aidbRoot: null,
			aidbReady: listingState !== undefined && (
				listingState.kind !== "pending" || retainedDocuments.current.length > 0
			),
			settings: DEFAULT_CORPUS_SETTINGS,
			topics: [],
			ready: transport.ready === true,
			updateStatus,
			clearStatus,
			refreshAidb,
			refreshMirrorFor,
			updateSettings,
			usePatchAidb: patchStore,
		}),
		[aidbBodies, aidbUnconfirmedBodies, aidbUnreadableBodies, documents, listingState, refreshAidb, transport.ready],
	);
	const storeReference = useRef<CorpusAdapterStore | null>(null);
	if (storeReference.current === null) {
		storeReference.current = new CorpusAdapterStore(storeState);
	} else {
		storeReference.current.update(storeState);
	}
	const store = storeReference.current;
	useEffect(() => store.publish(), [store, storeState]);
	return createElement(CorpusStoreContext.Provider, {value: store}, children);
}

export function useStore<TValue>(selector: (state: CorpusStoreState) => TValue): TValue {
	const store = useContext(CorpusStoreContext);
	if (store === null) throw new Error("useStore must be used within CorpusStoreProvider");
	const selectorReference = useRef(selector);
	selectorReference.current = selector;
	const selectionReference = useRef<{initialized: boolean; value?: TValue}>({initialized: false});
	const readSelection = useCallback(() => {
		const nextValue = selectorReference.current(store.getState());
		const previous = selectionReference.current;
		if (previous.initialized && Object.is(previous.value, nextValue)) return previous.value as TValue;
		selectionReference.current = {initialized: true, value: nextValue};
		return nextValue;
	}, [store]);
	const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
	return useSyncExternalStore(subscribe, readSelection, readSelection);
}
