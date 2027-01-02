const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const ANSI_BELL_CHARACTER = String.fromCharCode(7);
const BACKSPACE_CHARACTER = String.fromCharCode(8);

export type StyledCharacter = Readonly<{ character: string } & SgrStyle>;

const ANSI_ANY_SEQUENCE_AT_START = new RegExp(
  `^${ANSI_ESCAPE_CHARACTER}(?:\\][^${ANSI_BELL_CHARACTER}]*(?:${ANSI_BELL_CHARACTER}|${ANSI_ESCAPE_CHARACTER}\\\\)|\\[([0-?]*)[ -/]*([@-~]))`,
  "u",
);

type SgrStyle = { bold: boolean; dim: boolean; reverse: boolean; foreground: string | undefined };

function applyExtendedColor(style: SgrStyle, codes: readonly number[], index: number): number {
  const mode = codes[index + 1];
  const componentCount = mode === 5 ? 1 : mode === 2 ? 3 : 0;
  if (codes[index] === 38) {
    const components = codes.slice(index + 2, index + 2 + componentCount);
    style.foreground = componentCount > 0 && components.length === componentCount
      && components.every(component => Number.isInteger(component) && component >= 0 && component <= 255)
      ? `${mode};${components.join(";")}` : undefined;
  }
  return 1 + componentCount;
}

/** Applies one SGR parameter list, stepping over extended colours so their 2 is never read as dim. */
function applySgrParameters(style: SgrStyle, parameterText: string): void {
  const codes = (parameterText === "" ? "0" : parameterText).split(";").map((code) => code === "" ? 0 : Number(code));
  for (let codeIndex = 0; codeIndex < codes.length; codeIndex += 1) {
    const code = codes[codeIndex];
    switch (code) {
      case 38:
      case 48:
      case 58:
        codeIndex += applyExtendedColor(style, codes, codeIndex);
        break;
      case 0:
        style.bold = false;
        style.dim = false;
        style.reverse = false;
        style.foreground = undefined;
        break;
      case 1: style.bold = true; break;
      case 2: style.dim = true; break;
      case 7: style.reverse = true; break;
      case 22:
        style.bold = false;
        style.dim = false;
        break;
      case 27: style.reverse = false; break;
      default:
        if (code === undefined || code === 39 || !Number.isInteger(code)) style.foreground = undefined;
        else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) style.foreground = String(code);
    }
  }
}

/**
 * The visible characters of one row with their bold, dim, reverse and foreground state. An escape
 * cut off mid-sequence returns undefined, because the style of what follows it is unknowable.
 */
export function styledCharacters(rawLine: string): readonly StyledCharacter[] | undefined {
  const style: SgrStyle = { bold: false, dim: false, reverse: false, foreground: undefined };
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
