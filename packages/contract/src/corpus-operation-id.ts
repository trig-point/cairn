export const CORPUS_OPERATION_ID_PATTERN = "^[A-Za-z0-9._:-]{8,128}$";
const operationIdPattern = new RegExp(CORPUS_OPERATION_ID_PATTERN, "u");

export function isCorpusOperationId(value: unknown): value is string {
  return typeof value === "string" && operationIdPattern.test(value);
}
