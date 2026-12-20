import {MetaText, SectionLabel} from "./ui/index.ts";
import {folderOf} from "./adapters/path.ts";
import type {ParsedDoc} from "./core/index.ts";
import type {PreTicketEntry} from "./adapters/status-store.ts";
import {topicColorVar} from "./adapters/topic-color.ts";
import {topicsForDoc} from "./adapters/topics-helpers.ts";
import {DetailHostOverlay} from "./adapters/detail-host.tsx";
import {DetailHostHeader} from "./adapters/detail-host-header.tsx";
import {useStore} from "./adapters/store.ts";

interface DocDetailOverlayProps {
	doc: ParsedDoc | null;
	entry: PreTicketEntry | null;
	onClose: () => void;
}

/*
 * Doc metadata surface extracted from the deleted `doc-detail-sheet.tsx`
 * as part of E0.pre slice 3b. Renders inside a `DetailHostOverlay`
 * mounted at the AidbView level (where the original Sheet lived). The
 * Sheet's modal scrim is gone deliberately - design decision #9 of
 * `2026-05-29-e0-pre-detailhost-design.md`: no modal feel. Esc +
 * outside-click dismissal come from the Dialog primitive underneath
 * DetailHostOverlay.
 *
 * The web port keeps the read-only topic membership and activity sections.
 *
 * Header chrome (kind and basename) lives on DetailHostHeader here, not in
 * the body, same split as
 * `ticket-detail-content.tsx`'s `TicketDetailOverlay`.
 */
export function DocDetailOverlay({doc, entry, onClose}: DocDetailOverlayProps) {
	return (
		<DetailHostOverlay
			open={doc !== null}
			onDismiss={onClose}
			a11yTitle={doc?.h1 ?? doc?.basename ?? "Doc detail"}
			a11yDescription={doc?.path ?? "Doc detail"}
			header={
				doc ? (
					<DetailHostHeader
						kind="doc"
						title={doc.h1 ?? doc.basename}
					/>
				) : null
			}
		>
			{doc ? <DocDetailContent doc={doc} entry={entry} onClose={onClose} /> : null}
		</DetailHostOverlay>
	);
}

function DocDetailContent({
	doc,
	onClose,
}: {
	doc: ParsedDoc;
	entry?: PreTicketEntry | null;
	onClose: () => void;
}) {
	const settings = useStore((s) => s.settings);
	const folder = folderOf(doc.path);

	const docAudits = filterAuditsForPath(settings.statusAuditLog, doc.path);

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-col gap-1 pb-1">
				<div className="flex items-baseline gap-2">
					<span className="truncate font-mono text-xs text-muted-foreground">{doc.path}</span>
					{doc.suffix !== "none" && <MetaText>{doc.suffix}</MetaText>}
				</div>
				{folder && (
					<div className="text-[10px] text-muted-foreground/70">in {folder}</div>
				)}
			</div>

			<Section label="Topic">
				<DocTopicMembership docPath={doc.path} />
			</Section>

			<Section label="Activity">
				{docAudits.length === 0 ? (
					<p className="text-xs text-muted-foreground">No transitions yet.</p>
				) : (
					<ul className="flex flex-col gap-1 font-mono text-[10px]">
						{docAudits.slice(-25).reverse().map((a, i) => (
							<li
								key={`${a.timestamp}-${i}`}
								className="flex items-baseline gap-2 text-muted-foreground"
							>
								<span className="shrink-0 text-muted-foreground/70">
									{a.timestamp.slice(0, 10)}
								</span>
								<span className="flex-1">
									{a.before === a.after
										? a.note ?? "(link change)"
										: `${a.before ?? "-"} → ${a.after ?? "-"}${a.note ? ` · ${a.note}` : ""}`}
								</span>
								<span className="shrink-0 text-muted-foreground/60">
									{a.source}
								</span>
							</li>
						))}
					</ul>
				)}
			</Section>

			<div className="flex items-center justify-end gap-2 border-t pt-3">
				<button
					type="button"
					onClick={onClose}
					className="rounded px-3 py-1 text-xs text-muted-foreground hover:bg-surface-sunken/40 hover:text-foreground"
				>
					Done
				</button>
			</div>
		</div>
	);
}

function DocTopicMembership({docPath}: {docPath: string}) {
	const topics = useStore((s) => s.topics);
	const member = topicsForDoc(topics, docPath);
	return (
		<div className="flex flex-col gap-2">
			{member.length === 0 ? (
				<p className="text-xs text-muted-foreground">Not in any topic.</p>
			) : (
				<ul className="flex flex-wrap gap-1.5">
					{member.map((t) => (
						<li key={t.slug}>
							<span
								className="inline-flex items-center rounded-full border bg-surface-content/40 px-2 py-0.5 text-[10px]"
								style={{color: topicColorVar(t.color)}}
								title={`_topics/${t.slug}.md`}
							>
								{t.title}
							</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function Section({label, children}: {label: string; children: React.ReactNode}) {
	return (
		<div className="flex flex-col gap-2">
			<SectionLabel asChild>
				<h3>{label}</h3>
			</SectionLabel>
			{children}
		</div>
	);
}

function filterAuditsForPath<T extends {path: string}>(audits: readonly T[], path: string): T[] {
	return audits.filter((a) => a.path === path);
}
