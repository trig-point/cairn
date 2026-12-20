export const CORPUS_PATH = "/corpus";

export function corpusDocumentHref(relativePath: string): string {
  return `${CORPUS_PATH}?relativePath=${encodeURIComponent(relativePath)}`;
}
