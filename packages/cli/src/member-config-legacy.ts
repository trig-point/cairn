import { RETIRED_AGENT_CREDENTIALS_KEY } from "@cairn/contract/config";

export type MemberValueSpan = Readonly<{ start: number; end: number }>;

/** Source offsets preserve legacy number spellings that JSON.parse would lose. */
export function retiredMemberValueSpans(text: string, rejectDuplicates = false): readonly MemberValueSpan[] {
  let cursor = 0;
  const spans: MemberValueSpan[] = [];
  type Frame = { close: "}" | "]"; state: "first" | "member" | "value" | "after"; start?: number; keys?: Set<string>; opaque?: boolean };
  const frames: Frame[] = [];
  let rootComplete = false;
  const invalid = (): never => { throw new SyntaxError("member config is not valid JSON"); };
  const digit = () => text[cursor] !== undefined && text[cursor]! >= "0" && text[cursor]! <= "9";
  const whitespace = () => { while ([" ", "\t", "\r", "\n"].includes(text[cursor] ?? "")) cursor += 1; };
  const take = (expected: string) => { if (text[cursor] !== expected) invalid(); cursor += 1; };

  function string(): void {
    take('"');
    while (cursor < text.length) {
      const character = text[cursor++]!;
      if (character === '"') return;
      if (character.charCodeAt(0) < 32) invalid();
      if (character !== "\\") continue;
      const escaped = text[cursor++];
      if (escaped === "u") {
        for (let offset = 0; offset < 4; offset += 1) {
          const hex = text[cursor++];
          if (hex === undefined || !"0123456789abcdefABCDEF".includes(hex)) invalid();
        }
      } else if (escaped === undefined || !'"\\/bfnrt'.includes(escaped)) invalid();
    }
    invalid();
  }

  function number(): void {
    if (text[cursor] === "-") cursor += 1;
    if (text[cursor] === "0") cursor += 1;
    else {
      if (!digit()) invalid();
      while (digit()) cursor += 1;
    }
    if (text[cursor] === ".") {
      cursor += 1;
      if (!digit()) invalid();
      while (digit()) cursor += 1;
    }
    if (text[cursor] === "e" || text[cursor] === "E") {
      cursor += 1;
      if (text[cursor] === "+" || text[cursor] === "-") cursor += 1;
      if (!digit()) invalid();
      while (digit()) cursor += 1;
    }
  }

  function object(frame: Frame): void {
    const nameStart = cursor;
    string();
    const memberName: unknown = frames.length === 1 ? JSON.parse(text.slice(nameStart, cursor)) : undefined;
    if (frame.keys !== undefined) {
      const name = typeof memberName === "string" ? memberName : JSON.parse(text.slice(nameStart, cursor)) as string;
      if (frame.keys.has(name)) throw new SyntaxError("Duplicate member config key.");
      frame.keys.add(name);
    }
    whitespace(); take(":"); whitespace();
    delete frame.start;
    if (memberName === RETIRED_AGENT_CREDENTIALS_KEY) frame.start = cursor;
    frame.state = "value";
  }

  function finish(): void {
    const parent = frames.at(-1);
    if (parent === undefined) { rootComplete = true; return; }
    if (parent.start !== undefined) spans.push({ start: parent.start, end: cursor });
    parent.state = "after";
  }

  function value(): void {
    whitespace();
    const character = text[cursor];
    if (character === "{" || character === "[") {
      cursor += 1;
      const parent = frames.at(-1);
      const opaque = parent?.opaque === true || parent?.start !== undefined;
      frames.push({ close: character === "{" ? "}" : "]", state: "first", opaque,
        ...(character === "{" && rejectDuplicates && !opaque ? { keys: new Set<string>() } : {}) });
      return;
    }
    if (character === '"') string();
    else {
      const literal = ["true", "false", "null"].find(candidate => text.startsWith(candidate, cursor));
      if (literal !== undefined) cursor += literal.length;
      else number();
    }
    finish();
  }

  while (!rootComplete) {
    const frame = frames.at(-1);
    if (frame === undefined) { value(); continue; }
    whitespace();
    if ((frame.state === "first" || frame.state === "after") && text[cursor] === frame.close) {
      cursor += 1; frames.pop(); finish(); continue;
    }
    if (frame.state === "after") { take(","); frame.state = frame.close === "}" ? "member" : "value"; continue; }
    if (frame.close === "}" && (frame.state === "first" || frame.state === "member")) { object(frame); continue; }
    frame.state = "value"; value();
  }
  whitespace();
  if (cursor !== text.length) invalid();
  return spans;
}
