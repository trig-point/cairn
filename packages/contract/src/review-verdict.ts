const ESCAPE_CHARACTER = String.fromCodePoint(0x1b);
const BELL_CHARACTER = String.fromCodePoint(0x07);
const C1_CSI_INTRODUCER = String.fromCodePoint(0x9b);
const C1_OSC_INTRODUCER = String.fromCodePoint(0x9d);
const C1_STRING_TERMINATOR = String.fromCodePoint(0x9c);
const C1_STRING_INTRODUCERS = String.fromCodePoint(0x90, 0x98, 0x9e, 0x9f);
const END_OF_INPUT_PATTERN = "[\\s\\S]*$";
const SEVEN_BIT_CSI_PATTERN = `\\[[0-?]*[ -/]*(?:[@-~]|${END_OF_INPUT_PATTERN})`;
const C1_CSI_PATTERN = `${C1_CSI_INTRODUCER}[0-?]*[ -/]*(?:[@-~]|${END_OF_INPUT_PATTERN})`;
const GENERIC_ESC_PATTERN = `[ -/]*(?:[0-~]|${END_OF_INPUT_PATTERN})`;
const TERMINAL_ESCAPE_SEQUENCE_PATTERN = new RegExp(
  `${ESCAPE_CHARACTER}(?:\\][\\s\\S]*?(?:${BELL_CHARACTER}|${ESCAPE_CHARACTER}\\\\|$)|[PX^_][\\s\\S]*?(?:${ESCAPE_CHARACTER}\\\\|$)|${SEVEN_BIT_CSI_PATTERN}|${GENERIC_ESC_PATTERN})|${C1_CSI_PATTERN}|${C1_OSC_INTRODUCER}[\\s\\S]*?(?:${BELL_CHARACTER}|${C1_STRING_TERMINATOR}|$)|[${C1_STRING_INTRODUCERS}][\\s\\S]*?(?:${C1_STRING_TERMINATOR}|$)`,
  "gu",
);
const VERDICT_CANDIDATE_PATTERN = /^\s*VERDICT:/u;
const VERDICT_LINE_PATTERN = /^\s*VERDICT:\s*(\S(?:.*\S)?)\s*$/u;

type MachineVerdictExtraction =
  | {readonly status: "parsed"; readonly verdict: string}
  | {readonly status: "absent" | "malformed" | "ambiguous"; readonly verdict: null};

function stripTerminalControlCharacters(rawOutput: string): string {
  const normalizedOutput = rawOutput.replace(/\r\n?/gu, "\n");
  const withoutEscapeSequences = normalizedOutput.replace(TERMINAL_ESCAPE_SEQUENCE_PATTERN, "");
  let withoutControlCharacters = "";
  for (const character of withoutEscapeSequences) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    const isC0Control =
      codePoint <= 0x08 ||
      (codePoint >= 0x0b && codePoint <= 0x0c) ||
      (codePoint >= 0x0e && codePoint <= 0x1f);
    const isC1Control = codePoint >= 0x7f && codePoint <= 0x9f;
    if (!isC0Control && !isC1Control) withoutControlCharacters += character;
  }
  return withoutControlCharacters;
}

export function extractMachineVerdict(rawOutput: string): MachineVerdictExtraction {
  const normalizedOutput = stripTerminalControlCharacters(rawOutput);
  const lines = normalizedOutput.split("\n");
  const candidateLines = lines.filter((line) => VERDICT_CANDIDATE_PATTERN.test(line));
  if (candidateLines.length > 1) return {status: "ambiguous", verdict: null};
  const candidateLine = candidateLines[0];
  if (candidateLine === undefined) {
    return lines.some((line) => line.includes("VERDICT:"))
      ? {status: "malformed", verdict: null}
      : {status: "absent", verdict: null};
  }
  const verdict = VERDICT_LINE_PATTERN.exec(candidateLine)?.[1]?.trim();
  return verdict === undefined || verdict.length === 0
    ? {status: "malformed", verdict: null}
    : {status: "parsed", verdict};
}
