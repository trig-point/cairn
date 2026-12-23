const CLAUDE_MODE_FOOTER = /^(?:⏵⏵ (?:bypass permissions|accept edits|auto mode)|⏸ (?:plan mode|manual mode)) on(?: \(shift\+tab to cycle\))?(?: · .*| {2,}.*)?$/u;
// A narrow pane puts Claude's right-aligned notice on its own row. Only these may sit under the footer.
const CLAUDE_NOTICE_ROW = /^ {3,}(?:auto-compact next|\d{1,3}% until auto-compact|✔ Update installed · (?:\/restart|Restart) to apply)\s*$/u;

/** The index of the mode footer among a screen's ANSI-free rows, trailing blank rows dropped, or -1. */
export function claudeFooterIndex(rows: readonly string[]): number {
  const index = CLAUDE_NOTICE_ROW.test(rows.at(-1) ?? "") ? rows.length - 2 : rows.length - 1;
  return CLAUDE_MODE_FOOTER.test(rows[index]?.trim() ?? "") ? index : -1;
}
