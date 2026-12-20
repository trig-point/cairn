/** One labelled part of a keel task line; a null label means the line had no recognized parts. */
export type TaskTextPart = Readonly<{ label: string | null; markdown: string }>;

/** Bodies longer than this clamp behind "Show more". */
export const TASK_TEXT_CLAMP_CHARACTERS = 400;

const FLAG_PREFIX = /^(?:OPS|SPIKE) \(no PR\):\s*/u;
const OPERATOR_CITATION = /^\(operator(?:,| ruling\b| re-ruling\b)/u;
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const DONE_NOTE = new RegExp(`(?:[;.,:]|(?<=\\)))\\s+(Done(?: is\\b| when\\b| includes\\b|:| \\d{4}-\\d{2}-\\d{2}\\b| ${MONTH} \\d{1,2}\\b))`, "u");
const QUOTE_MARKS = new Set(['"', "“", "”"]);

/** Index of the parenthesis closing the one at `open`, skipping parentheses inside quotes; -1 if unbalanced. */
function closingParenthesis(text: string, open: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (QUOTE_MARKS.has(character)) quoted = !quoted;
    else if (!quoted && character === "(") depth += 1;
    else if (!quoted && character === ")" && (depth -= 1) === 0) return index;
  }
  return -1;
}

function extractCitations(text: string): { rest: string; citations: string[] } {
  const citations: string[] = [];
  let rest = "";
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("(", index);
    const close = open < 0 ? -1 : closingParenthesis(text, open);
    if (open < 0 || close < 0) {
      rest += text.slice(index);
      break;
    }
    if (!OPERATOR_CITATION.test(text.slice(open))) {
      rest += text.slice(index, open + 1);
      index = open + 1;
      continue;
    }
    citations.push(text.slice(open + 1, close).trim());
    rest += text.slice(index, open).trimEnd();
    index = close + 1;
  }
  return { rest: rest.trim(), citations };
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Splits a raw keel task line for display. Recognized parts are the operator citations in parentheses
 * and a trailing Done note; everything else is what the task does. Words and quotes stay as written.
 */
export function splitTaskText(line: string): TaskTextPart[] {
  const { rest, citations } = extractCitations(line.replace(FLAG_PREFIX, ""));
  const done = DONE_NOTE.exec(rest);
  const main = (done ? rest.slice(0, done.index) : rest).trim();
  const doneNote = done ? rest.slice(done.index + done[0].length - (done[1]?.length ?? 0)).trim() : "";
  if (citations.length === 0 && doneNote === "") return [{ label: null, markdown: main }];
  const operator = citations.map(capitalized);
  const parts: TaskTextPart[] = [
    { label: "What it does", markdown: main },
    { label: "Operator", markdown: operator.length === 1 ? operator.join("") : operator.map((citation) => `- ${citation}`).join("\n") },
    { label: "Done", markdown: doneNote },
  ];
  return parts.filter((part) => part.markdown !== "");
}

export function taskTextLength(parts: readonly TaskTextPart[]): number {
  return parts.reduce((total, part) => total + part.markdown.length, 0);
}
