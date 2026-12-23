// The smallest QR code in half blocks is 11 rows; a few stacked progress bars are ordinary output.
const DRAWING_ROWS = 8;

// A drawing is that many rows in a row, each only block characters and spaces with at least one block.
export function holdsBlockDrawing(text: string): boolean {
  let rows = 0;
  return text.split(/\r\n|\n|\r/u).some((line) => {
    rows = /^[\s\u2580-\u259F]*$/u.test(line) && /[\u2580-\u259F]/u.test(line) ? rows + 1 : 0;
    return rows >= DRAWING_ROWS;
  });
}
