import { randomUUID } from "node:crypto";

/** The word in the BEGIN and END lines around repository data; none of these texts holds it, so none can end the data early. */
export function evidenceBoundary(texts: readonly string[]): string {
  let boundary: string;
  do { boundary = `REVIEW-EVIDENCE-${randomUUID()}`; }
  while (texts.some(text => text.includes(boundary)));
  return boundary;
}
