/** The most an agent's input line takes on either wire: its rows as JSON. */
export const MAX_INPUT_LINE_ROWS = 200;
export const MAX_INPUT_LINE_JSON_BYTES = 32 * 1024;

/** The rows that stand in an input line, none for an empty one; tooLong when they do not fit, unread when the screen showed no line. */
export type InputLineRows = Readonly<{
  rows?: readonly string[] | undefined;
  tooLong?: true | undefined;
  unread?: true | undefined;
  clearable?: false | undefined;
}>;

/**
 * How long one Cancel may take: the take-back, then one press and redraw for each of up to
 * MAX_INPUT_LINE_ROWS rows. Under the connector's default 60 s action budget.
 */
export const CANCEL_CALL_DEADLINE_MILLISECONDS = 45_000;

export function fitsInputLine(rows: readonly string[]): boolean {
  return rows.length <= MAX_INPUT_LINE_ROWS && new TextEncoder().encode(JSON.stringify(rows)).byteLength <= MAX_INPUT_LINE_JSON_BYTES;
}

export function inputLineRows(rows: readonly string[], clearable = true): InputLineRows {
  return {
    ...(fitsInputLine(rows) ? { rows: [...rows] } : { tooLong: true }),
    ...(clearable ? {} : { clearable: false }),
  };
}
