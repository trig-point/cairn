import type {Meta, StoryObj} from "@storybook/react-vite";
import {useEffect} from "react";

import {AidbView} from "./aidb-view.tsx";
import {NavStoreProvider, createNavStore, usePatchAidb} from "./adapters/nav-context.tsx";
import {ShellProvider, useShell} from "./adapters/shell-context.tsx";
import {CorpusStoreProvider} from "./adapters/store.ts";
import {TabStrip} from "./adapters/tab-strip.tsx";
import {CorpusProvider, CorpusStateStore, type CorpusTransportContextValue} from "./state.ts";
import {CorpusDesktop} from "./ui/index.ts";

const meta = {
	title: "Features/AIDB/AidbView",
	component: AidbView,
	parameters: {layout: "fullscreen"},
	tags: ["autodocs", "integration"],
} satisfies Meta<typeof AidbView>;

export default meta;

type Story = StoryObj<typeof meta>;

const nodeId = "story-node";
const readerPath = "docs/architecture.md";
const readAt = "2026-09-16T18:00:00.000Z";
const documents = [
	{relativePath: readerPath, title: "Architecture guide", kind: "guide", modifiedAt: "2026-09-16T18:00:00.000Z"},
	{relativePath: "notes/launch-plan.md", title: "Launch plan", kind: "plan", modifiedAt: "2026-09-15T14:30:00.000Z"},
	{relativePath: "research/transport.md", title: "Transport research", kind: "research", modifiedAt: "2026-09-12T09:15:00.000Z"},
];
type StoryDocument = (typeof documents)[number];
const largeCorpusDocuments: StoryDocument[] = Array.from(
	{length: 2_000},
	(_unused, documentIndex) => ({
		relativePath: `docs/document-${String(documentIndex).padStart(4, "0")}.md`,
		title: `Document ${String(documentIndex).padStart(4, "0")}`,
		kind: "guide",
		modifiedAt: "2026-09-16T18:00:00.000Z",
	}),
);
// A Map, not a record: the key is the path the view asks for, so a literal
// "__proto__" would read off the prototype instead of missing.
const bodies = new Map<string, string>([
	[
		readerPath,
		"# Architecture guide\n\nThe reader renders the document body the sidecar returned. This longer paragraph exercises the reading surface with enough prose to make its available width visible at desktop sizes while preserving the actual typography and wrapping behavior reviewers will see in the application.",
	],
	["notes/launch-plan.md", "# Launch plan\n\nThe launch plan depends on the [[Architecture guide]]."],
	["research/transport.md", "# Transport research\n\nThird document."],
]);

function seededTransport(entries: StoryDocument[], listingPending = false): CorpusTransportContextValue {
	const store = new CorpusStateStore();
	const listingRequestId = "story-listing";
	store.beginListing(listingRequestId, nodeId);
	if (!listingPending) store.receiveListing({
		type: "corpus.listing",
		requestId: listingRequestId,
		documents: [...entries],
		truncated: false,
		source: "host-folder",
		readAt,
	});
	let readCounter = 0;
	return {
		store,
		hostNodeId: nodeId,
		ready: true,
		requestStatus: () => null,
		requestListing: () => null,
		readDocument: (_requestNodeId, relativePath) => {
			if (entries.length > 100) return null;
			const requestId = `story-read-${(readCounter += 1)}`;
			store.beginDocument(requestId, nodeId, relativePath);
			store.receive({
				type: "corpus.document",
				requestId,
				relativePath,
				content: bodies.get(relativePath) ?? `# ${relativePath}\n\nNo fixture body.`,
				source: "host-folder",
				readAt: "2026-11-12T16:00:00.000Z",
			});
			return requestId;
		},
	};
}

function OpenReaderOnMount({path}: {path: string}): null {
	const {openReader} = useShell();
	useEffect(() => {
		openReader(path);
	}, [openReader, path]);
	return null;
}

function OpenDocDetailOnMount({path}: {path: string}): null {
	const patchAidb = usePatchAidb();
	useEffect(() => {
		patchAidb({detailPath: path});
	}, [patchAidb, path]);
	return null;
}

function renderBrowser(options: {
	entries?: StoryDocument[];
	listingPending?: boolean;
	openPath?: string;
	detailPath?: string;
	height?: string;
} = {}): React.JSX.Element {
	const navStore = createNavStore();
	return (
		<CorpusProvider value={seededTransport(options.entries ?? documents, options.listingPending)}>
			<CorpusStoreProvider>
				<NavStoreProvider store={navStore}>
					<ShellProvider>
						{options.openPath === undefined ? null : <OpenReaderOnMount path={options.openPath} />}
						{options.detailPath === undefined ? null : <OpenDocDetailOnMount path={options.detailPath} />}
						{/* Mirrors CorpusPage: the tokens are scoped to this root, and the desktop
						    takes its height from the app window, which a fullscreen story lacks. */}
						<CorpusDesktop
							className="flex h-screen flex-col"
							style={{height: options.height ?? "100vh"}}
						>
							<TabStrip />
							<div className="min-h-0 flex-1">
								<AidbView />
							</div>
						</CorpusDesktop>
					</ShellProvider>
				</NavStoreProvider>
			</CorpusStoreProvider>
		</CorpusProvider>
	);
}

export const Default: Story = {
	render: () => renderBrowser(),
};

export const Tree: Story = {
	render: () => renderBrowser(),
};

export const Reader: Story = {
	render: () => renderBrowser({openPath: readerPath}),
};

/** The document detail drawer, which portals out of the page. */
export const DocDetail: Story = {
	render: () => renderBrowser({detailPath: readerPath}),
};

export const Empty: Story = {
	render: () => renderBrowser({entries: []}),
};

export const LargeCorpus: Story = {
	render: () => renderBrowser({entries: largeCorpusDocuments, height: "600px"}),
};

/** The listing was asked for and has not answered: the document area shows the pending panel. */
export const ListingPending: Story = {
	render: () => renderBrowser({listingPending: true}),
};
