import {diffLines} from "diff";
import {stripStagingControlKeys} from "./inbox-actions.ts";

export interface InboxDiffRow {
	type: "add" | "del" | "ctx";
	text: string;
}

/**
 * The line diff an inbox review shows for a staged update: the live document against exactly the
 * bytes promotion would write. The staging-only control keys are stripped first, so the diff never
 * shows a line that promotion drops.
 */
export function inboxDiffRows(live: string, stagedRaw: string): InboxDiffRow[] {
	const rows: InboxDiffRow[] = [];
	for (const part of diffLines(live, stripStagingControlKeys(stagedRaw))) {
		const type = part.added ? "add" : part.removed ? "del" : "ctx";
		const lines = part.value.split("\n");
		if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		for (const text of lines) rows.push({type, text});
	}
	return rows;
}
