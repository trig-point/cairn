import type { ViewId } from "./views.ts";
export type TabKind =
	| { kind: "doc"; path: string; backStack: string[] }
	| { kind: "ticket"; key: string; backStack: string[] }
	| { kind: "topic"; slug: string; backStack: string[] };
export interface ReaderTab {
	id: string;
	content: TabKind;
	origin: ViewId;
}
