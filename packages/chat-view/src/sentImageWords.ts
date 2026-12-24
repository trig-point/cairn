import { ATTACHMENT_LINE_PREFIX } from "@cairn/contract";

const LEADING_TOKEN = /^\[Image #\d+\] ?/u;

/**
 * Strips the words an agent records for its images out of the text, for each image's own box. Lines are read
 * from the end and "[Image #N]" from the start, never more than there are images, so a merged turn's earlier
 * text and the operator's own words stay.
 */
export function splitImageWords(text: string, imageCount: number): Readonly<{ text: string; words: readonly string[] }> {
  const tokens: string[] = [];
  let rest = text;
  while (tokens.length < imageCount) {
    const token = LEADING_TOKEN.exec(rest)?.[0];
    if (token === undefined) break;
    tokens.push(token.trim());
    rest = rest.slice(token.length);
  }
  const lines = rest.split("\n");
  const attached: string[] = [];
  const blocks: string[] = [];
  let end = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = (lines[index] as string).trim();
    if (line === "") continue;
    // The record puts its blocks after the attached lines, so an "[image]" above one was typed.
    const found = line.startsWith(ATTACHMENT_LINE_PREFIX) ? attached : line === "[image]" && attached.length === 0 ? blocks : null;
    if (found === null || found.length === imageCount) break;
    found.unshift(line);
    end = index;
  }
  const words = Array.from({ length: imageCount }, (_, index) => [
    tokens[index],
    attached[index - imageCount + attached.length],
    blocks[index - imageCount + blocks.length],
  ].filter((word) => word !== undefined).join("\n"));
  return { text: end === lines.length ? rest : lines.slice(0, end).join("\n").trimEnd(), words };
}
