/** An ask's ID as the ask store takes it, which is any hex of this shape. */
export const ASK_ID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** The longest text of a question or an answer, and the most that is shown beside a receipt's result. */
export const ASK_TEXT_MAX_CHARS = 20_000;
