import type {LucideIcon} from "lucide-react";
import {Activity, BookText, ClipboardCheck, FileText, History, Inbox, Layers, Mic, Scroll, Settings, Share2, Sparkles, SquareTerminal, Ticket} from "lucide-react";

export type ViewId =
	| "tickets"
	| "aidb"
	| "topics"
	| "graph"
	| "journal"
	| "handoffs"
	| "inbox"
	| "suggestions"
	| "audit"
	| "launcher"
	| "loop-monitor"
	| "meeting"
	| "ledger"
	| "settings";
type ViewGroup = "workflows" | "tools" | "system";

export interface ViewDef {
	id: ViewId;
	label: string;
	icon: LucideIcon;
	group: ViewGroup;
	/** Gated views are hidden from the sidebar + keyboard cycle when their
	 *  source data is empty. C14 uses this for Topics, only visible after
	 *  ≥1 topic file appears in `_topics/`. The keyboard cycle keys
	 *  (⌘1..⌘N) re-number around hidden gated views to keep slots stable
	 *  for visible ones. */
	gated?: boolean;
}

export const VIEWS: ViewDef[] = [
	{id: "tickets", label: "Tickets", icon: Ticket, group: "workflows"},
	{id: "aidb", label: "Docs", icon: FileText, group: "workflows"},
	{id: "topics", label: "Topics", icon: Layers, group: "workflows", gated: true},
	// C32: doc↔ticket↔topic force-graph. Gated on having relational data to
	// show (≥1 topic or ≥1 doc→ticket link) so the empty graph never clutters
	// the sidebar before any structure exists.
	{id: "graph", label: "Graph", icon: Share2, group: "workflows", gated: true},
	// C16: dedicated viewer for the feedback journal. Gated on having ≥1 entry,
	// the app ships with an empty (or missing) journal and there's no point
	// in cluttering the sidebar before any feedback has been logged.
	{id: "journal", label: "Journal", icon: BookText, group: "tools", gated: true},
	// C21: dedicated viewer for point-in-time handoff docs. Gated on ≥1
	// handoff under the canonical `_global/<org>/<project>/handoffs/`
	// path so the sidebar stays uncluttered until the first handoff exists.
	{id: "handoffs", label: "Handoffs", icon: Scroll, group: "tools", gated: true},
	// C27.0b: review queue for MCP-staged writes under `_inbox/`. Gated on ≥1
	// staged file so it's invisible until the desktop app writes something,
	// nothing surfaces here until the user has something to promote/discard.
	{id: "inbox", label: "Inbox", icon: Inbox, group: "tools", gated: true},
	// CAI-124: review queue for machine suggestions (label/dup/bridge) from the
	// producer artifact. Gated on ≥1 suggestion so it stays hidden until the
	// producer has run and found something worth reviewing.
	{id: "suggestions", label: "Suggestions", icon: Sparkles, group: "tools", gated: true},
	// C7: read-only view of the append-only status audit log (audit_entries).
	// Gated on ≥1 recorded transition so a fresh install (no status edits yet)
	// doesn't show an empty log in the sidebar.
	{id: "audit", label: "Audit log", icon: History, group: "tools", gated: true},
	// CAI-139: multi-model cockpit spike (real claude in an embedded pty +
	// cairn-aidb via --mcp-config) alongside the Warp launcher. Ungated so the
	// spike is reachable; revisit placement when the cockpit graduates (CAI-140).
	{id: "launcher", label: "Cockpit", icon: SquareTerminal, group: "tools"},
	// CAI-284: monitor for the autonomous-loop runs (reads <appDataDir>/loop-runs).
	// Ungated like Cockpit: the view has its own empty state + Refresh, so it stays
	// reachable before the first run is mirrored there.
	{id: "loop-monitor", label: "Loop", icon: Activity, group: "tools"},
	// CAI-429: the in-meeting surface (control-center rung of the zoom ladder).
	// Ungated: a meeting is started deliberately, and the view carries the
	// pre-seeded open loops that make starting one worthwhile.
	{id: "meeting", label: "Meeting", icon: Mic, group: "tools"},
	// CAI-402: the Verified Research Ledger (receipt-verified panel disagreement).
	// Ungated like Cockpit/Loop/Meeting: it carries its own example-run switcher
	// and the four "silence is never all-clear" states, so it stays reachable
	// before a live research run is persisted for it to read.
	{id: "ledger", label: "Ledger", icon: ClipboardCheck, group: "tools"},
	{id: "settings", label: "Settings", icon: Settings, group: "system"},
];
