// Three rows of nothing but block characters and spaces: a QR code or block art, not a progress bar in a log.
const DRAWN_ROWS = /(?:^[^\S\n]*[\u2580-\u259F](?:[\u2580-\u259F]|[^\S\n])*$\n?){3}/mu;

export function holdsBlockDrawing(text: string): boolean {
  return DRAWN_ROWS.test(text);
}
