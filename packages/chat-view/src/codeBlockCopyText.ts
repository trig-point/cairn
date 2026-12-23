// Trailing line breaks are dropped, so a paste into a terminal does not run the last line.
export function codeBlockCopyText(rendered: string): string {
  return rendered.replace(/(?:\r?\n)+$/u, "");
}
