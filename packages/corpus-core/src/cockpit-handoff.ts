/*
 * CAI-149: cockpit session transfer (Warp → cockpit), the WRITE half.
 *
 * The make-or-break cockpit feature: from a live terminal session, hand the work
 * off so the cockpit picks it up as a multi-model team's orchestrator. The
 * crucible (deep research + 3-of-3 adversarial panel) decided this is a SUMMARY
 * handoff, not a live session-resume: concurrent resume is unsafe on every CLI
 * (append-only JSONL, no inter-process lock), and the only safe live path (fork)
 * re-ingests a huge transcript. The unlock: the `/to-cockpit` trigger runs INSIDE
 * the live session, so the agent already holds the conversation in context and
 * authors its OWN compact handoff: no session-id capture, no fork, no corruption.
 *
 * This tool is the durable "front door": the agent calls it with the summary it
 * wrote; the server persists one JSON descriptor into a pickup queue the cockpit
 * (a separate Tauri process) drains on window-open and while running. The queue
 * dir is the same cockpit cache tree the blackboard lives under.
 *
 * Sandwich (deterministic-first): the LLM authors the summary (only it can), this
 * deterministic server validates + persists, and the deterministic cockpit
 * consumes. Nothing here touches the durable AIDB corpus: that still goes through
 * the `_inbox` gate.
 */
import {randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {mkdir, rename, writeFile} from "node:fs/promises";
import path from "node:path";
import {accountCacheFolder} from "@cairn/contract/config";

/** Cap the summary so a runaway transcript can't be dumped here: the whole point
 *  is a COMPACT handoff, and the cockpit folds it into the orchestrator's argv
 *  (`--append-system-prompt`), which is bounded. 64 KiB is generous for a summary. */
export const MAX_SUMMARY_BYTES = 64 * 1024;

export interface HandoffInput {
	/** The full handoff markdown the agent authored from its own context. */
	summary: string;
	/** Short human label for the pickup list / pane (e.g. "CAI-149 cockpit transfer"). */
	title: string;
	/** Working directory of the origin session: the cockpit spawns the orchestrator
	 *  here so file paths in the summary resolve. Optional. */
	cwd?: string;
	/** Writer identity, stamped for provenance (e.g. "warp:claude"). */
	source?: string;
}

export interface HandoffResult {
	id: string;
	path: string;
	bytes: number;
}

/** The on-disk descriptor. Field names are shared with the Rust reader
 *  (`cockpit.rs` Handoff): keep them in sync. */
export interface HandoffRecord {
	id: string;
	title: string;
	summary: string;
	cwd: string | null;
	source: string;
	createdAt: string;
}

export function handoffDir(): string {
	return path.join(accountCacheFolder(homedir()), "cockpit", "handoff");
}

/** Validate + persist one handoff descriptor into the pickup queue. Returns the
 *  written path and id. Write is atomic (temp + rename) so the cockpit never reads
 *  a half-written descriptor mid-poll. */
export async function writeHandoff(input: HandoffInput): Promise<HandoffResult> {
	const summary = input.summary?.trim() ?? "";
	if (!summary) {
		throw new Error("summary is empty: author the handoff before transferring");
	}
	const bytes = Buffer.byteLength(summary, "utf8");
	if (bytes > MAX_SUMMARY_BYTES) {
		throw new Error(
			`summary is ${bytes} bytes, over the ${MAX_SUMMARY_BYTES}-byte cap: write a COMPACT handoff (task, state, files, open issues, last action), not a transcript dump`,
		);
	}
	const title = input.title?.trim() || "Session handoff";
	const cwd = input.cwd?.trim() || null;
	const source = input.source?.trim() || "mcp:unknown";

	const id = randomUUID();
	const record: HandoffRecord = {
		id,
		title,
		summary,
		cwd,
		source,
		createdAt: new Date().toISOString(),
	};

	const dir = handoffDir();
	await mkdir(dir, {recursive: true});
	const finalPath = path.join(dir, `${id}.json`);
	// Atomic publish: write to a sibling temp then rename (rename is atomic on the
	// same filesystem), so a concurrent cockpit poll sees the file all-or-nothing.
	const tmpPath = path.join(dir, `.${id}.json.tmp`);
	const body = JSON.stringify(record, null, 2);
	await writeFile(tmpPath, body, {encoding: "utf8", mode: 0o600});
	await rename(tmpPath, finalPath);

	return {id, path: finalPath, bytes};
}
