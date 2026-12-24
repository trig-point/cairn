/** Draws Claude's empty input box and shows typed keys in it. Cairn calls an agent waiting only when it sees that box. */
export const standInAgentPath = import.meta.filename;

let draft = "";

function paint(): void {
  const rule = "\u2500".repeat(process.stdout.columns);
  process.stdout.write(`\u001b[2J\u001b[H${rule}\r\n\u276f ${draft}\r\n${rule}\r\n  \u23f5\u23f5 auto mode on (shift+tab to cycle)`
    + `\u001b[2;${String(3 + draft.length)}H`);
}

if (import.meta.main) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (chunk: Buffer) => {
    for (const character of chunk.toString("utf8")) {
      if (character === "\u0003") {
        process.exit(0);
      }
      if (character === "\u0015") {
        draft = "";
      } else if (character >= " ") {
        draft += character;
      }
    }
    paint();
  });
  process.stdout.on("resize", paint);
  paint();
}
