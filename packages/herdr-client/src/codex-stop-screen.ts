export const CODEX_ELAPSED_SOURCE = String.raw`(?:<1s|(?:(?:\d+h )?\d+m )?\d+s)`;
export const CODEX_WIDGET_SUBMIT_PATTERN = /\benter to submit answer\b/iu;
export const CODEX_QUEUE_HEADING_PATTERN = /^• Queued follow-up inputs$/u;
export const CODEX_QUEUE_COUNT_PATTERN = new RegExp(String.raw`^\? 1 question(?: · ${CODEX_ELAPSED_SOURCE})?$`, "u");
export const CODEX_QUEUE_OPEN_HINT_PATTERN = /^(?:⇧|shift\+)← to answer$/u;
export const CODEX_QUEUE_SUBMIT_PATTERN = /\benter submit (?:⌃|ctrl\+)\] skip (?:⇧|shift\+)→ main prompt\b/u;
export const CODEX_STATUS_PARAGRAPH_PATTERN = new RegExp(
  String.raw`^\S.*? \(${CODEX_ELAPSED_SOURCE} \u2022 esc to interrupt\)(?:$|(?: ·| )?…$| · )`,
  "u",
);
export const CODEX_APPROVAL_FOOTER = "Press enter to confirm or esc to cancel";
const STREAM_INTERRUPT_FOOTER = /^ {2,}(?:← for agents · )?esc to interrupt(?:$|\s{2,}| · )/u;

export function readCodexStopScreen(lines: readonly string[]): "approval" | "question" | "menu" | "working" | "unclear" {
  const painted = lines.map((line) => line.trimEnd());
  const rows = painted.map((line) => line.trim().replace(/\s+/gu, " ")).filter(Boolean);
  const footer = painted.findLastIndex((row) => row !== "");
  const beforeFooter = painted.slice(0, footer).findLastIndex((row) => row === "");
  const footerBlock = painted.slice(beforeFooter + 1, footer + 1).join(" ").trim().replace(/\s+/gu, " ");
  if (footerBlock.includes(CODEX_APPROVAL_FOOTER)) return "approval";
  if (CODEX_QUEUE_SUBMIT_PATTERN.test(footerBlock) || CODEX_WIDGET_SUBMIT_PATTERN.test(footerBlock)) return "question";
  const prompt = painted.findLastIndex((row) => row.startsWith("\u203a"));
  let abovePrompt = painted.slice(0, prompt);
  const queue = painted.findLastIndex((row) => CODEX_QUEUE_HEADING_PATTERN.test(row));
  const queueRows = painted.slice(queue + 1, prompt > queue ? prompt : painted.length);
  if (queue >= 0 && queueRows.every((row) => row === "" || /^\s|^─{10,}$/u.test(row))) {
    if (queueRows.some((row) => /^\? \d+ questions?\b/u.test(row.trimStart()))) return "question";
    if (prompt < queue) return "unclear";
    abovePrompt = abovePrompt.slice(0, queue);
  }
  if (prompt < 0) return "unclear";
  const statusEnd = abovePrompt.findLastIndex((row) => row !== "" && !/^─{10,}$/u.test(row));
  const beforeStatus = abovePrompt.slice(0, statusEnd + 1).findLastIndex((row) => row === "");
  const status = beforeStatus + 1;
  const activeRows = rows.slice(rows.findLastIndex((row) => row.startsWith("\u203a")));
  if (activeRows.some((row) => /^(?:›\s*\d+[.)]\s|\/\S+\s{1,})|\b(?:esc to cancel|enter to select)\b/iu.test(row))) return "menu";
  const streaming = footer > prompt && STREAM_INTERRUPT_FOOTER.test(painted[footer] ?? "");
  return streaming || CODEX_STATUS_PARAGRAPH_PATTERN.test(painted[status] ?? "") ? "working" : "unclear";
}
