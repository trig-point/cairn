import type {Meta, StoryObj} from "@storybook/react-vite";
import type {ServerMessage} from "@cairn/contract";
import {expect, userEvent, waitFor, within} from "storybook/test";

import {InboxView} from "./inbox-view.tsx";
import type {PublishApprovalControl} from "../transport/index.ts";
import {corpusInboxCapturedFrames} from "./inbox-captured-frames.ts";
import {CorpusInboxProvider, CorpusInboxStore, type CorpusInboxTransport} from "./inbox-state.ts";

const meta = {
	title: "Features/Inbox/InboxView",
	component: InboxView,
	parameters: {layout: "fullscreen"},
	tags: ["autodocs", "integration"],
} satisfies Meta<typeof InboxView>;

export default meta;

type Story = StoryObj<typeof meta>;

const nodeId = "mac";

function captured(name: string): ServerMessage {
	const frame = corpusInboxCapturedFrames[name];
	if (frame === undefined) throw new Error(`no captured frame named ${name}`);
	return frame;
}

/** Answers every request with a captured reply, rewritten to the request's own id. */
function replayTransport(replies: Readonly<{
	listing: string;
	promote?: string;
	discard?: string;
}>): CorpusInboxTransport {
	const store = new CorpusInboxStore();
	let requestCounter = 0;
	const answer = (name: string | undefined, requestId: string): void => {
		if (name === undefined) return;
		queueMicrotask(() => store.receive({...captured(name), requestId} as ServerMessage));
	};
	return {
		store,
		ready: true,
		requestInbox: (listingNodeId) => {
			const requestId = `story-inbox-${String((requestCounter += 1))}`;
			store.beginListing(requestId, listingNodeId);
			answer(replies.listing, requestId);
			return requestId;
		},
		promote: (_nodeId, stagedRelativePath) => {
			const requestId = `story-promote-${String((requestCounter += 1))}`;
			const outcome = store.beginAction(requestId, "promote", stagedRelativePath);
			answer(replies.promote, requestId);
			return outcome;
		},
		discard: (_nodeId, stagedRelativePath) => {
			const requestId = `story-discard-${String((requestCounter += 1))}`;
			const outcome = store.beginAction(requestId, "discard", stagedRelativePath);
			answer(replies.discard, requestId);
			return outcome;
		},
	};
}

function renderInbox(transport: CorpusInboxTransport, viewNodeId: string | undefined,
	publishApproval?: PublishApprovalControl): React.JSX.Element {
	return (
		<CorpusInboxProvider value={transport}>
			{/* Mirrors InboxPage: the desktop main panel's padding around a full-height view. */}
			<div className="corpus-desktop flex h-screen flex-col">
				<main className="min-h-0 flex-1 overflow-hidden p-4">
					<InboxView nodeId={viewNodeId} publishApproval={publishApproval} />
				</main>
			</div>
		</CorpusInboxProvider>
	);
}

export const Empty: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listingEmpty"}), nodeId),
};

function approvalControl(approvalRequired: boolean): PublishApprovalControl {
	const reading = {kind: "ready", rootId: "a".repeat(64), approvalRequired} as const;
	return {activate: () => () => undefined, read: () => reading, subscribe: () => () => undefined,
		save: () => undefined, refresh: () => undefined};
}

export const EmptyApprovalOn: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listingEmpty"}), nodeId, approvalControl(true)),
};

export const EmptyApprovalOff: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listingEmpty"}), nodeId, approvalControl(false)),
};

export const Entries: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listing"}), nodeId),
	play: async ({canvasElement}) => {
		const canvas = within(canvasElement);
		await waitFor(() => expect(canvas.getByText("This line was rewritten by the staged update.")).toBeVisible());
	},
};

export const CreateSelected: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listing"}), nodeId),
	play: async ({canvasElement}) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole("button", {name: /Inbox capture new note/u}));
		await waitFor(() => expect(canvas.getByText("A staged create the operator reads before promoting it.")).toBeVisible());
		await expect(canvas.getByRole("heading", {name: "What it holds"})).toBeVisible();
	},
};

export const RefusalToast: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "listingAfter", promote: "refusedCollision"}), nodeId),
	play: async ({canvasElement}) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole("button", {name: /Collision target/u}));
		await userEvent.click(canvas.getByRole("button", {name: "Promote"}));
		await waitFor(() => expect(canvas.getByText(/not overwritten\./u)).toBeVisible());
	},
};

export const TokenSession: Story = {
	args: {nodeId},
	render: () => renderInbox(replayTransport({listing: "refusedTokenSession"}), nodeId),
	play: async ({canvasElement}) => {
		const canvas = within(canvasElement);
		await waitFor(() => expect(canvas.getByText(/open only to an operator/u)).toBeVisible());
		await expect(canvas.queryByRole("button", {name: "Promote"})).toBeNull();
		await expect(canvas.queryByRole("button", {name: "Discard"})).toBeNull();
	},
};

export const CanonicalNotConnected: Story = {
	args: {nodeId: undefined},
	render: () => renderInbox(replayTransport({listing: "listing"}), undefined),
	play: async ({canvasElement}) => {
		const canvas = within(canvasElement);
		await waitFor(() => expect(canvas.getByText(/canonical machine is not connected/u)).toBeVisible());
	},
};
