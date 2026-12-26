export const CODEX_ELAPSED_SOURCE = String.raw`(?:<1s|(?:(?:\d+h )?\d+m )?\d+s)`;
export const CODEX_WIDGET_SUBMIT_PATTERN = /\benter to submit answer\b/iu;
export const CODEX_QUEUE_HEADING_PATTERN = /^• Queued follow-up inputs$/u;
export const CODEX_QUEUE_COUNT_PATTERN = new RegExp(String.raw`^\? 1 question(?: · ${CODEX_ELAPSED_SOURCE})?$`, "u");
export const CODEX_QUEUE_OPEN_HINT_PATTERN = /^(?:⇧|shift\+)← to answer$/u;
export const CODEX_QUEUE_SUBMIT_PATTERN = /^enter submit (?:⌃|ctrl\+)\] skip (?:⇧|shift\+)→ main prompt$/u;
export const CODEX_STATUS_PARAGRAPH_PATTERN = new RegExp(
  String.raw`^\u2022 (?:Working|Waiting for background terminal) \(${CODEX_ELAPSED_SOURCE} \u2022 esc to interrupt\)`,
  "u",
);
export const CODEX_APPROVAL_FOOTER = "Press enter to confirm or esc to cancel";

export function readCodexStopScreen(lines: readonly string[]): "approval" | "question" | "menu" | "working" | "unclear" {
  const rows = lines.map((line) => line.trim().replace(/\s+/gu, " ")).filter(Boolean);
  const bottom = rows.at(-1) ?? "";
  if (bottom === CODEX_APPROVAL_FOOTER) return "approval";
  if (CODEX_QUEUE_SUBMIT_PATTERN.test(bottom) || CODEX_WIDGET_SUBMIT_PATTERN.test(bottom)) return "question";
  const queue = rows.findLastIndex((row) => CODEX_QUEUE_HEADING_PATTERN.test(row));
  if (queue >= 0 && CODEX_QUEUE_COUNT_PATTERN.test(rows[queue + 1] ?? "")
    && CODEX_QUEUE_OPEN_HINT_PATTERN.test(rows[queue + 2] ?? "")) return "question";

  const prompt = rows.findLastIndex((row) => row.startsWith("\u203a"));
  const status = rows.findLastIndex((row) => CODEX_STATUS_PARAGRAPH_PATTERN.test(row));
  if (prompt < 0 || status < 0 || prompt <= status) return "unclear";
  const activeRows = rows.slice(status + 1);
  if (activeRows.some((row) => /^(?:›\s*\d+[.)]\s|\/\S+\s{1,})|\b(?:esc to cancel|enter to select)\b/iu.test(row))) return "menu";
  return prompt >= rows.length - 4 ? "working" : "unclear";
}
