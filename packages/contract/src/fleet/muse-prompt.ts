import { styledCharacters, type StyledCharacter } from "../terminal-paint.ts";

const VOICE_HINT = /^─{2,} Voice input \((?:⌥ \+ v|Alt\+V) to start\)(?: · ctrl\+o to expand)? ─{10,}$/u;
const LOWER_RULE = /^─{10,}$/u;
const FOOTER = /^[^·]+(?: · [^·]+){3,}$/u;
const ACTIVITY = /^[◈◇◆] .+ \((?:[^()]+ · )?esc to interrupt\)$/u;

export function readMusePrompt(screen: string): "empty" | "working" | "unknown" {
  const rows = screen.split(/\r\n?|\n/u).map(raw => {
    const paint = styledCharacters(raw);
    return { paint, text: paint?.map(({ character }) => character).join("").trim() };
  });
  while (rows[rows.length - 1]?.text === "") rows.pop();
  const [upper, input, lower, footer] = rows.slice(-4);
  if (!FOOTER.test(footer?.text ?? "") || !LOWER_RULE.test(lower?.text ?? "")
    || !VOICE_HINT.test(upper?.text ?? "") || !emptyInput(input?.paint, lower?.paint)) return "unknown";
  const activity = rows.slice(0, -4).reverse().find(row => row.text !== "" && !row.text?.startsWith("⚠ Usage low"))?.text;
  return activity !== undefined && ACTIVITY.test(activity) ? "working" : "empty";
}

function emptyInput(input: readonly StyledCharacter[] | undefined, lower: readonly StyledCharacter[] | undefined): boolean {
  if (input === undefined || lower === undefined) return false;
  const markerIndex = input.findIndex(({ character }) => character.trim() !== "");
  const marker = input[markerIndex];
  if (marker?.character !== "❯") return false;
  const rest = input.slice(markerIndex + 1);
  if (rest.length === 0) return true;
  if (rest[0]?.character.trim() !== "") return false;
  let lastText = rest.length - 1;
  while (rest[lastText]?.character.trim() === "") lastText -= 1;
  if (lastText < 0) return rest.every(({ foreground }) => foreground === undefined || foreground === marker.foreground);

  // Muse paints tips like the box rule, whose color depends on the theme.
  const rule = lower.filter(({ character }) => character.trim() !== "");
  const color = rule[0]?.foreground;
  return color !== undefined && rule.every(({ foreground, reverse }) => foreground === color && !reverse)
    && rest.slice(1, lastText + 1).every(({ foreground, reverse }) => foreground === color && !reverse);
}
