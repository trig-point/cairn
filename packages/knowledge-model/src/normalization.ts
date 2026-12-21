export function normalizeSurfaceForm(surfaceForm: string): string {
  return surfaceForm
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("und")
    .normalize("NFC");
}
