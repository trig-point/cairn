export function dockerWindowsPipeMissing(detail: string): boolean {
  return /(?:open|dial)\s+[\\/]{2}\.[\\/]pipe[\\/][^:\r\n]+:\s*the system cannot find the file specified/iu.test(detail);
}
