// The desktop tokens are scoped to .corpus-desktop, which this component's root
// carries. Importing here means no consumer, route or story, can forget them.
import "./ui/corpus-desktop.css";
import {useCallback, useEffect, useMemo, useState, useSyncExternalStore} from "react";
import {unavailablePublishApproval, type PublishApprovalControl} from "../transport/publish-approval.ts";
import {emptyInboxText} from "./approval-texts.ts";
import {toast} from "sonner";
import {Check, RefreshCcw, Trash2} from "lucide-react";
import {useReaderFontSize} from "./adapters/use-reader-font-size.ts";
import {MarkdownView} from "./markdown-view.tsx";
import {
	promoteResultFromReply,
	selectPromotionNotices,
	selectUnreportedProposalNotice,
	type PromoteInboxResult,
} from "./promotion-notices.ts";
import {CorpusDesktop, EmptyState, StatusBadge} from "./ui/index.ts";
import {Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, cn} from "../../shared/ui/index.ts";
import {formatCount} from "../../shared/viewerFormat.ts";
import {
	useCorpusInbox,
	useCorpusInboxTransport,
	type CorpusInboxEntry,
	type CorpusInboxListingState,
	type CorpusInboxRefusal,
	type CorpusInboxSession,
	type CorpusSecretScan,
} from "./inbox-state.ts";

/** A promote or discard the plane did not carry out, typed by the refusal when one came back. */
class InboxRequestError extends Error {
	readonly refusal: CorpusInboxRefusal | null;
	constructor(refusal: CorpusInboxRefusal | null, message: string) {
		super(message);
		this.name = "InboxRequestError";
		this.refusal = refusal;
	}
}

function refusalReason(error: unknown): CorpusInboxRefusal["corpusInboxRefusal"] {
	return error instanceof InboxRequestError ? error.refusal?.corpusInboxRefusal : undefined;
}

function stagedRefusalMessage(error: unknown): string | undefined {
	if (!(error instanceof InboxRequestError) || refusalReason(error) !== "stale") return undefined;
	if (error.message === "Corpus is busy. Try again.") return error.message;
	if (error.message.startsWith("[STAGED_DOC_CONFLICT] ")) return "Refresh and review the changed entry.";
	return undefined;
}

/*
 * C27.4: a staged UPDATE will overwrite an existing live doc, so the review
 * surface is a line diff (live → what-will-be-written) rather than a preview.
 * The canonical machine computes the rows; the web only renders them.
 */
function UpdateDiff({rows}: {rows: NonNullable<CorpusInboxEntry["diff"]>}) {
	return (
		// A div instead of the desktop's pre: preflight's pre rule reads mono font tokens no stylesheet defines.
		<div className="overflow-x-auto font-mono text-[12px] leading-relaxed">
			{rows.map((row, rowIndex) => (
				<div
					key={rowIndex}
					className={cn(
						"whitespace-pre-wrap px-2",
						row.type === "add" && "bg-[var(--diff-add-bg)]",
						row.type === "del" && "bg-[var(--diff-remove-bg)]",
					)}
				>
					<span
						className={cn(
							"mr-2 select-none",
							row.type === "add" && "text-[var(--diff-add-fg)]",
							row.type === "del" && "text-[var(--diff-remove-fg)]",
							row.type === "ctx" && "text-muted-foreground/40",
						)}
					>
						{row.type === "add" ? "+" : row.type === "del" ? "−" : " "}
					</span>
					{row.text || " "}
				</div>
			))}
		</div>
	);
}

const PLANE_SOURCE_PREFIX = "cairn-plane:";

function relParent(promotesTo: string): string {
	const separatorIndex = promotesTo.lastIndexOf("/");
	return separatorIndex === -1 ? "(root)" : promotesTo.slice(0, separatorIndex);
}

// The plane stamps a writer's connection token into the source; the browser shows only which writer it was.
function sourceLabel(source: string): string {
	return source.startsWith(PLANE_SOURCE_PREFIX) ? "cairn-plane" : source;
}

function stagedLabel(stagedAt: string | null): string | null {
	if (!stagedAt) return null;
	const stagedDate = new Date(stagedAt);
	return Number.isNaN(stagedDate.getTime()) ? stagedAt : stagedDate.toLocaleString();
}

function announcePromotion(
	result: PromoteInboxResult,
	entry: CorpusInboxEntry,
): void {
	const unreported = selectUnreportedProposalNotice(result, entry);
	for (const notice of [...selectPromotionNotices(result), ...(unreported === null ? [] : [unreported])]) {
		if (notice.tone === "success") {
			toast.success(notice.text);
		} else {
			toast.warning(notice.text);
		}
	}
}

/** CAI-294: chips for the topic memberships an MCP writer proposed. The web has
 *  no topic index, so a slug is shown as proposed without claiming it exists. */
function ProposedTopicChips({slugs}: {slugs: readonly string[]}) {
	if (slugs.length === 0) return null;
	return (
		<>
			{slugs.map((slug) => (
				<StatusBadge key={slug} tone="accent" mono title={`Promoting proposes this doc for the "${slug}" topic`}>
					#{slug}
				</StatusBadge>
			))}
		</>
	);
}

/** CAI-296: the workflow status an MCP writer proposed for this doc, applied at
 *  promote. A clear-proposal renders distinctly (the writer asked to remove the
 *  doc's status). */
function ProposedStatusChip({entry}: {entry: CorpusInboxEntry}) {
	if (entry.clearProposedStatus) {
		return (
			<StatusBadge tone="warn" mono title="Promoting clears this doc's workflow status">
				clear status
			</StatusBadge>
		);
	}
	if (entry.proposedStatus) {
		return (
			<StatusBadge tone="accent" mono title={`Promoting sets this doc's status to "${entry.proposedStatus}"`}>
				status: {entry.proposedStatus}
			</StatusBadge>
		);
	}
	return null;
}

interface InboxRowProps {
	entry: CorpusInboxEntry;
	selected: boolean;
	onSelect: (entry: CorpusInboxEntry) => void;
}

function InboxRow({entry, selected, onSelect}: InboxRowProps) {
	const when = stagedLabel(entry.stagedAt);
	return (
		<li>
			<button
				type="button"
				onClick={() => onSelect(entry)}
				className={cn(
					"flex w-full flex-col items-start gap-1 rounded-md border px-3 py-2.5 text-left text-sm transition-colors",
					selected
						? "border-accent bg-accent/10"
						: "border-border bg-card hover:bg-muted/40",
				)}
			>
				<span className="flex w-full items-center gap-1.5">
					{entry.op === "update" ? (
						<span className="inline-flex shrink-0 items-center rounded-full bg-[var(--diff-add-bg)] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[var(--diff-add-fg)]">
							Update
						</span>
					) : entry.op === "create-topic" ? (
						<span className="inline-flex shrink-0 items-center rounded-full bg-accent/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-accent">
							New topic
						</span>
					) : null}
					<span className="font-medium text-foreground line-clamp-1">{entry.title}</span>
				</span>
				<span className="truncate font-mono text-[11px] text-muted-foreground">
					{relParent(entry.promotesTo)}
				</span>
				<div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
					{entry.source ? (
						<StatusBadge tone="neutral" mono uppercase className="bg-muted/50">
							{sourceLabel(entry.source)}
						</StatusBadge>
					) : null}
					<ProposedTopicChips slugs={entry.proposedTopics} />
					<ProposedStatusChip entry={entry} />
					{when ? <span>{when}</span> : null}
				</div>
			</button>
		</li>
	);
}

type SecretFinding = CorpusSecretScan["findings"][number];

/** Kind and position only: the toast never repeats the text that matched or the destination. */
function secretFindingPlace(finding: SecretFinding): string {
	if (finding.where === "path") return `${finding.kind} in the destination path`;
	const column = finding.column === null ? "" : `, column ${String(finding.column)}`;
	const place = finding.where === "frontmatter" ? "a frontmatter entry at line" : "line";
	return `${finding.kind} at ${place} ${String(finding.line)}${column}`;
}

function secretDetectedMessage(scan: CorpusSecretScan): string {
	return `Not promoted: this entry contains token-like content (${scan.findings.map(secretFindingPlace).join("; ")}). ` +
		"Edit the staged entry so the match is gone, or discard it." +
		(scan.topicProposal ? " Topic proposals cannot be promoted with token-like content." : "");
}

/** Map a promote failure to a user-facing toast message. */
function promoteErrorMessage(error: unknown, entry: CorpusInboxEntry): string {
	const reason = refusalReason(error);
	const secretScan = error instanceof InboxRequestError ? error.refusal?.secretScan : undefined;
	if (reason === "secret-detected" && secretScan !== undefined) return secretDetectedMessage(secretScan);
	if (reason === "secret-scan-failed") return "Not promoted: the secret scan could not run. The entry is still staged.";
	if (reason === "collision") return `A file already exists at ${entry.promotesTo}, not overwritten.`;
	if (reason === "stale") return stagedRefusalMessage(error) ?? `${entry.promotesTo} changed since this update was staged; discard and regenerate it.`;
	// CAI-379: a wipe is the one promote failure that is about DATA, not workflow. The
	// refusal's own text says what would be lost, in bytes.
	if (reason === "wipe") return `WIPE BLOCKED: ${(error as Error).message}`;
	return `Promote failed: ${(error as Error).message}`;
}

/** CAI-304: the Inbox detail header: title/target, proposed topic + status chips,
 *  and the Discard/Promote actions. */
function InboxDetailHeader({
	selected,
	busy,
	onPromote,
	onDiscardClick,
}: {
	selected: CorpusInboxEntry;
	busy: boolean;
	onPromote: (entry: CorpusInboxEntry) => void;
	onDiscardClick: (entry: CorpusInboxEntry) => void;
}) {
	return (
		<div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="truncate text-sm font-medium text-foreground">{selected.title}</span>
				<span className="truncate font-mono text-[11px] text-muted-foreground">
					{selected.op === "update" ? "overwrites" : "promotes to"}: {selected.promotesTo}
				</span>
				{selected.proposedTopics.length > 0 ? (
					<span className="flex flex-wrap items-center gap-1.5 pt-1 text-[10px] text-muted-foreground">
						adds to topic:
						<ProposedTopicChips slugs={selected.proposedTopics} />
					</span>
				) : null}
				{selected.proposedStatus || selected.clearProposedStatus ? (
					<span className="flex flex-wrap items-center gap-1.5 pt-1 text-[10px] text-muted-foreground">
						<ProposedStatusChip entry={selected} />
					</span>
				) : null}
			</div>
			<div className="flex shrink-0 items-center gap-2">
				<Button size="sm" variant="destructive" disabled={busy} onClick={() => onDiscardClick(selected)}>
					<Trash2 className="size-3.5" />
					Discard
				</Button>
				<Button size="sm" disabled={busy} onClick={() => onPromote(selected)}>
					<Check className="size-3.5" />
					Promote
				</Button>
			</div>
		</div>
	);
}

function InboxHeader({
	session,
	total,
	refreshing,
	onRefresh,
}: {
	session: CorpusInboxSession;
	total: number;
	refreshing: boolean;
	onRefresh: (() => void) | null;
}) {
	return (
		<div className="flex items-baseline justify-between gap-2">
			<div className="flex items-baseline gap-2">
				<h2 className="text-base font-semibold">Inbox</h2>
				{session === "operator" ? (
					<span className="text-xs text-muted-foreground">
						{total} staged · review then promote or discard
					</span>
				) : null}
			</div>
			{onRefresh === null ? null : (
				<Button size="sm" variant="ghost" onClick={onRefresh} disabled={refreshing}>
					<RefreshCcw className="size-3.5" />
					Refresh
				</Button>
			)}
		</div>
	);
}

function InboxEntries({
	emptyText,
	entries,
	selected,
	busy,
	onSelect,
	onPromote,
	onDiscardClick,
}: {
	entries: readonly CorpusInboxEntry[];
	selected: CorpusInboxEntry | null;
	busy: boolean;
	onSelect: (entry: CorpusInboxEntry) => void;
	onPromote: (entry: CorpusInboxEntry) => void;
	onDiscardClick: (entry: CorpusInboxEntry) => void;
	emptyText: string;
}) {
	if (entries.length === 0) {
		return (
			<EmptyState
				variant="panel"
				className="flex-1"
				message={emptyText}
			/>
		);
	}
	return (
		<div className="grid min-h-0 flex-1 grid-cols-[minmax(16rem,22rem)_1fr] gap-3">
			{/* Master list */}
			<ul className="flex flex-col gap-2 overflow-y-auto pr-1">
				{entries.map((entry) => (
					<InboxRow
						key={entry.stagedRelativePath}
						entry={entry}
						selected={selected?.stagedRelativePath === entry.stagedRelativePath}
						onSelect={onSelect}
					/>
				))}
			</ul>

			{/* Detail / preview */}
			{selected ? (
				<div className="flex min-h-0 flex-col gap-3 rounded-md border border-border bg-card">
					<InboxDetailHeader
						selected={selected}
						busy={busy}
						onPromote={onPromote}
						onDiscardClick={onDiscardClick}
					/>
					<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
						{selected.diff !== null ? (
							<UpdateDiff rows={selected.diff} />
						) : selected.stagedBody !== null ? (
							<>
								{selected.stagedBodyTruncated ? (
									<div className="mb-2 text-xs text-muted-foreground" data-testid="inbox-body-truncated">
										Showing the start of a {formatCount(selected.bytes)}-byte staged file; the rest is past the plane's size cap.
									</div>
								) : null}
								<MarkdownView markdown={selected.stagedBody} />
							</>
						) : null}
					</div>
				</div>
			) : null}
		</div>
	);
}

type PromoteOptions = Readonly<{allowWipe?: boolean}>;

/** Why the view has no rows to show, or null when the operator's listing is in. */
function unavailableMessage(
	nodeId: string | undefined,
	session: CorpusInboxSession,
	listing: CorpusInboxListingState,
): string | null {
	if (nodeId === undefined) return "The canonical machine is not connected, so the inbox cannot be listed.";
	if (session === "token") return "The inbox is open only to an operator signed in through Cloudflare Access.";
	if (listing.kind === "refused") return `The inbox could not be listed: ${listing.refusal.message}`;
	if (listing.kind === "unknown") return `The inbox could not be listed: ${listing.message}`;
	return null;
}

const readNoApproval = () => unavailablePublishApproval;
const subscribeNoApproval = () => () => undefined;

export function InboxView({nodeId, publishApproval}: {nodeId: string | undefined; publishApproval?: PublishApprovalControl | undefined}) {
	const approval = useSyncExternalStore(publishApproval?.subscribe ?? subscribeNoApproval, publishApproval?.read ?? readNoApproval);
	useEffect(() => publishApproval?.activate(), [publishApproval]);
	const transport = useCorpusInboxTransport();
	const {session, listing, entries: inboxEntries} = useCorpusInbox();
	// A staged body renders through the reader's MarkdownView, which sizes itself based on this preference.
	useReaderFontSize();
	const {ready, requestInbox} = transport;

	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [confirmDiscard, setConfirmDiscard] = useState<CorpusInboxEntry | null>(null);
	const [busy, setBusy] = useState(false);

	// The listing is also the session probe: a token session is refused it, and
	// once that is known nothing further is asked.
	useEffect(() => {
		if (nodeId === undefined || !ready || transport.store.getSnapshot().session === "token") return;
		requestInbox(nodeId);
	}, [nodeId, ready, requestInbox, transport.store]);

	// Keep a valid selection as the list changes (promote/discard removes rows).
	const selected = useMemo(
		() => inboxEntries.find((entry) => entry.stagedRelativePath === selectedPath) ?? inboxEntries[0] ?? null,
		[inboxEntries, selectedPath],
	);

	// A resend goes out only while the row is still listed; a listing may have dropped it since the refusal.
	const stillStaged = useCallback(
		(entry: CorpusInboxEntry): CorpusInboxEntry => {
			const listed = transport.store.getSnapshot().entries
				.some((listedEntry) => listedEntry.stagedRelativePath === entry.stagedRelativePath);
			if (listed) return entry;
			const message = `no staged entry at ${entry.stagedRelativePath}: already promoted, discarded, or never staged`;
			throw new InboxRequestError(
				{code: "corpus-inbox-refused", corpusInboxRefusal: "entry-not-found", message},
				message,
			);
		},
		[transport.store],
	);

	const promoteInbox = useCallback(
		async (entry: CorpusInboxEntry, options: PromoteOptions = {}): Promise<PromoteInboxResult> => {
			if (nodeId === undefined) throw new InboxRequestError(null, "the canonical machine is not connected");
			const outcome = await transport.promote(nodeId, entry.stagedRelativePath, {
				...(options.allowWipe === undefined ? {} : {allowWipe: options.allowWipe}),
			});
			if (outcome.kind === "promoted") return promoteResultFromReply(outcome.reply);
			if (outcome.kind === "refused") throw new InboxRequestError(outcome.refusal, outcome.refusal.message);
			throw new InboxRequestError(null, outcome.kind === "unknown" ? outcome.message : "unexpected reply");
		},
		[nodeId, transport],
	);

	const discardInbox = useCallback(
		async (entry: CorpusInboxEntry): Promise<void> => {
			if (nodeId === undefined) throw new InboxRequestError(null, "the canonical machine is not connected");
			const outcome = await transport.discard(nodeId, entry.stagedRelativePath);
			if (outcome.kind === "discarded") return;
			if (outcome.kind === "refused") throw new InboxRequestError(outcome.refusal, outcome.refusal.message);
			throw new InboxRequestError(null, outcome.kind === "unknown" ? outcome.message : "unexpected reply");
		},
		[nodeId, transport],
	);

	const onPromote = useCallback(
		async (entry: CorpusInboxEntry) => {
			setBusy(true);
			try {
				// A wipe is the one promote refusal the operator may force, so the confirm offers it (CAI-379).
				let result: PromoteInboxResult;
				try {
					result = await promoteInbox(entry);
				} catch (error) {
					if (refusalReason(error) !== "wipe") throw error;
					const forced = window.confirm(`${(error as Error).message}\n\nPromote anyway?`);
					if (!forced) throw error;
					result = await promoteInbox(stillStaged(entry), {allowWipe: true});
				}
				announcePromotion(result, entry);
			} catch (error) {
				toast.error(promoteErrorMessage(error, entry));
			} finally {
				setBusy(false);
			}
		},
		[promoteInbox, stillStaged],
	);

	const onDiscard = useCallback(
		async (entry: CorpusInboxEntry) => {
			setBusy(true);
			try {
				await discardInbox(entry);
				toast.success("Discarded staged entry");
			} catch (error) {
				toast.error(stagedRefusalMessage(error) ?? `Discard failed: ${(error as Error).message}`);
			} finally {
				setBusy(false);
				setConfirmDiscard(null);
			}
		},
		[discardInbox],
	);

	const unavailable = unavailableMessage(nodeId, session, listing);
	const canRefresh = ready && nodeId !== undefined && session !== "token";

	return (
		<CorpusDesktop className="flex h-full flex-col gap-3">
			<InboxHeader
				session={session}
				total={inboxEntries.length}
				refreshing={listing.kind === "pending"}
				onRefresh={canRefresh && nodeId !== undefined ? () => void requestInbox(nodeId) : null}
			/>

			{unavailable !== null ? (
				<EmptyState variant="panel" className="flex-1" message={unavailable} />
			) : session !== "operator" || (listing.kind === "pending" && inboxEntries.length === 0) ? (
				<div className="text-sm text-muted-foreground">Loading…</div>
			) : (
				<InboxEntries
					emptyText={emptyInboxText(approval)}
					entries={inboxEntries}
					selected={selected}
					busy={busy}
					onSelect={(clicked) => setSelectedPath(clicked.stagedRelativePath)}
					onPromote={(entry) => void onPromote(entry)}
					onDiscardClick={setConfirmDiscard}
				/>
			)}

			<Dialog
				open={confirmDiscard !== null}
				onOpenChange={(open) => !open && setConfirmDiscard(null)}
			>
				<DialogContent className="max-w-sm">
					<DialogHeader>
						<DialogTitle className="text-sm">Discard staged entry?</DialogTitle>
						<DialogDescription className="text-xs text-muted-foreground">
							Permanently deletes <span className="font-mono">{confirmDiscard?.promotesTo}</span>{" "}
							from the staging area. It is not promoted into the AIDB.
						</DialogDescription>
					</DialogHeader>
					<div className="flex items-center justify-end gap-2">
						<Button size="sm" variant="ghost" onClick={() => setConfirmDiscard(null)}>
							Cancel
						</Button>
						<Button
							size="sm"
							variant="destructive"
							disabled={busy}
							onClick={() => confirmDiscard && void onDiscard(confirmDiscard)}
						>
							<Trash2 className="size-3.5" />
							Discard
						</Button>
					</div>
				</DialogContent>
			</Dialog>
		</CorpusDesktop>
	);
}
