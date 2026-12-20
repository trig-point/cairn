import {ArrowLeft, FileText, Ticket as TicketIcon, Hash} from "lucide-react";
import type {ReactNode} from "react";

/*
 * E0.pre, DetailHost header. Back-stack affordance on the left
 * (decision #10): label-bearing `← <identifier>` rather than a bare
 * chevron, disabled + dimmed when the stack is empty. Right of that,
 * a KIND ▸ title breadcrumb. Actions slot on the far right.
 *
 * Slice 1/3 (Topics) only exercises the `canBack=false` path, the
 * per-tab back-stack lands with the Docs slice when the shell state
 * model flips. The disabled-back affordance still renders here so the
 * header layout is final-shaped from day one.
 */
export type DetailHostKind = "doc" | "ticket" | "topic";

function KindGlyph({kind}: {kind: DetailHostKind}) {
	switch (kind) {
		case "doc":
			return <FileText aria-hidden className="size-3 text-kind-doc" />;
		case "ticket":
			return <TicketIcon aria-hidden className="size-3 text-kind-ticket" />;
		case "topic":
			return <Hash aria-hidden className="size-3 text-kind-topic" />;
	}
}

function kindLabel(kind: DetailHostKind): string {
	switch (kind) {
		case "doc":
			return "Doc";
		case "ticket":
			return "Ticket";
		case "topic":
			return "Topic";
	}
}

export function DetailHostHeader({
	kind,
	title,
	backLabel,
	onBack,
	actions,
}: {
	kind: DetailHostKind;
	title: string;
	/** When provided, the back affordance shows `← {backLabel}` and is
	 *  enabled. Absent = disabled placeholder (empty back-stack). */
	backLabel?: string | undefined;
	onBack?: (() => void) | undefined;
	actions?: ReactNode | undefined;
}) {
	const canBack = Boolean(backLabel && onBack);
	return (
		<header className="flex h-10 shrink-0 items-center gap-2 border-b px-4 text-xs">
			<button
				type="button"
				onClick={canBack ? onBack : undefined}
				disabled={!canBack}
				aria-label={canBack ? `Back to ${backLabel}` : "Back (no history)"}
				title={canBack ? `Back to ${backLabel}` : "No back history"}
				className={[
					"inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5",
					"text-muted-foreground transition-colors",
					canBack
						? "hover:bg-muted/40 hover:text-foreground"
						: "cursor-not-allowed opacity-40",
				].join(" ")}
			>
				<ArrowLeft className="size-3" />
				<span className="max-w-[12ch] truncate">{backLabel ?? "Back"}</span>
			</button>
			<div className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
				<KindGlyph kind={kind} />
				<span className="shrink-0 text-[10px] uppercase tracking-wider">
					{kindLabel(kind)}
				</span>
				<span aria-hidden className="shrink-0 text-muted-foreground/50">
					▸
				</span>
				<span
					className="min-w-0 truncate text-foreground"
					title={title}
				>
					{title}
				</span>
			</div>
			{actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
		</header>
	);
}
