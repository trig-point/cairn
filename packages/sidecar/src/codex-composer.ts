// The Codex composer's layout, shared by the question reader and the input submission check.

export const CODEX_PROMPT_GLYPH = "\u203a";
// Codex reshapes the rows around the composer between releases, so only the tail is searched.
export const CODEX_TAIL_ROWS = 8;
export const PLAIN_RULE_PATTERN = /^(─)\1{9,}$/u;
const CODEX_STATUS_ROW_PATTERN = /^\s+\S.* \u00b7 /u;

export function lastCodexPromptRow(texts: readonly string[], from: number, depth: number): Readonly<{ index: number; hasUpperRule: boolean }> | undefined {
  for (let index = from; index >= 0 && index > from - depth; index -= 1) {
    if (texts[index]?.startsWith(CODEX_PROMPT_GLYPH) === true) {
      return { index, hasUpperRule: PLAIN_RULE_PATTERN.test(texts[index - 1] ?? "") };
    }
  }
  return undefined;
}

/**
 * The rows of the draft in Codex's ruled box (rule, prompt row, wraps, rule, status row), or undefined
 * without that layout. Rows keep their indent: only a glyph or rule in the first column is the box's.
 */
export function codexRuledDraftRows(paintedRows: readonly string[]): readonly string[] | undefined {
  const rows = paintedRows.map((row) => row.trimEnd());
  const bottom = rows.findLastIndex((row) => row !== "");
  const lowerRule = rows.findLastIndex((row) => PLAIN_RULE_PATTERN.test(row));
  if (lowerRule <= bottom - CODEX_TAIL_ROWS || !CODEX_STATUS_ROW_PATTERN.test(rows[lowerRule + 1] ?? "")) return undefined;
  const prompt = lastCodexPromptRow(rows, lowerRule - 1, lowerRule);
  if (prompt?.hasUpperRule !== true) return undefined;
  return [(rows[prompt.index] ?? "").slice(CODEX_PROMPT_GLYPH.length), ...rows.slice(prompt.index + 1, lowerRule)];
}

/**
 * What the box shows for a long paste. Codex folds CR and CRLF to LF, drops other control characters
 * but tab, then counts code points. The text must arrive with its escape sequences already removed.
 */
export function codexPasteMarker(text: string): string {
  const pasted = text.replace(/\r\n?/gu, "\n").replace(/[^\P{Cc}\n\t]/gu, "");
  return `[Pasted Content ${String([...pasted].length)} chars]`;
}
