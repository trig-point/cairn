const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const ANSI_BELL_CHARACTER = String.fromCharCode(7);
const BACKSPACE_CHARACTER = String.fromCharCode(8);

export type StyledCharacter = Readonly<{ character: string; bold: boolean; dim: boolean; reverse: boolean }>;

const ANSI_ANY_SEQUENCE_AT_START = new RegExp(
  `^${ANSI_ESCAPE_CHARACTER}(?:\\][^${ANSI_BELL_CHARACTER}]*(?:${ANSI_BELL_CHARACTER}|${ANSI_ESCAPE_CHARACTER}\\\\)|\\[([0-?]*)[ -/]*([@-~]))`,
  "u",
);

type SgrStyle = { bold: boolean; dim: boolean; reverse: boolean };

/** Applies one SGR parameter list, stepping over extended colours so their 2 is never read as dim. */
function applySgrParameters(style: SgrStyle, parameterText: string): void {
  const codes = (parameterText === "" ? "0" : parameterText).split(";").map((code) => code === "" ? 0 : Number(code));
  for (let codeIndex = 0; codeIndex < codes.length; codeIndex += 1) {
    const code = codes[codeIndex];
    if (code === 38 || code === 48 || code === 58) {
      codeIndex += codes[codeIndex + 1] === 5 ? 2 : codes[codeIndex + 1] === 2 ? 4 : 1;
    } else if (code === 0) {
      style.bold = false;
      style.dim = false;
      style.reverse = false;
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 7) {
      style.reverse = true;
    } else if (code === 27) {
      style.reverse = false;
    } else if (code === 22) {
      style.bold = false;
      style.dim = false;
    }
  }
}

/**
 * The visible characters of one row with their bold, dim and reverse state. An escape
 * cut off mid-sequence returns undefined, because the style of what follows it is unknowable.
 */
export function styledCharacters(rawLine: string): readonly StyledCharacter[] | undefined {
  const style: SgrStyle = { bold: false, dim: false, reverse: false };
  const characters: StyledCharacter[] = [];
  let rest = rawLine;
  while (rest.length > 0) {
    if (rest.startsWith(ANSI_ESCAPE_CHARACTER)) {
      const sequence = ANSI_ANY_SEQUENCE_AT_START.exec(rest);
      if (sequence === null) {
        return undefined;
      }
      if (sequence[2] === "m") {
        applySgrParameters(style, sequence[1] ?? "");
      }
      rest = rest.slice(sequence[0].length);
      continue;
    }
    const character = String.fromCodePoint(rest.codePointAt(0) ?? 0);
    if (character !== BACKSPACE_CHARACTER) {
      characters.push({ character, ...style });
    }
    rest = rest.slice(character.length);
  }
  return characters;
}

export function claudeSuggestionGlyph(rawRow: string): StyledCharacter | undefined {
  const [first, ...suggestion] = (styledCharacters(rawRow) ?? []).filter((styled) => styled.character.trim() !== "");
  const [initial, ...rest] = suggestion;
  return first?.character === "❯" && initial !== undefined
    && (suggestion.every((styled) => styled.dim)
      || initial.reverse && rest.length > 0 && rest.every((styled) => styled.dim)) ? first : undefined;
}

/**
 * The glyph's own paint when a row is the glyph and then a suggestion painted dim. Only that paint
 * tells a suggestion from typed text, so a non-dim character, no suggestion, no ANSI at all or an
 * incomplete escape gives undefined. Spaces carry no visible paint and are not judged.
 */
export function dimSuggestionGlyph(rawRow: string, glyph: string): StyledCharacter | undefined {
  const [first, ...suggestion] = (styledCharacters(rawRow) ?? []).filter((styled) => styled.character.trim() !== "");
  return first?.character === glyph && suggestion.length > 0 && suggestion.every((styled) => styled.dim)
    ? first
    : undefined;
}
