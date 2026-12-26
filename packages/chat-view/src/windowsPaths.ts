// A drive path or a \\server\share path. A space stays inside it only when another backslash follows in the same name.
const WINDOWS_PATH = /(?:(?<![A-Za-z0-9])[A-Za-z]:\\|(?<!\\)\\\\[^\\\s<>"|]+\\)[^\s<>"|]*(?:(?: +[^\\\s<>:"|?*]+)+(?=\\)[^\s<>"|]*)*/gu;

interface Token {
  readonly start: { readonly offset: number };
}

interface CompileContext {
  readonly stack: Array<{ value?: string; children?: unknown[]; position?: { end?: unknown } }>;
  sliceSerialize(token: Token): string;
  enter(node: { type: "break" }, token: Token): void;
}

interface Processor {
  parser?: (document: string, file: unknown) => unknown;
  data(): { fromMarkdownExtensions?: unknown[] };
}

/**
 * A remark plugin: Markdown drops a backslash before punctuation, which breaks a Windows path in
 * plain text. The parser reports each one it drops, and those inside a path are put back.
 */
export function remarkWindowsPaths(this: unknown): void {
  const processor = this as Processor;
  const parse = processor.parser;
  if (parse === undefined) return;
  let paths: Array<readonly [start: number, end: number]> = [];
  processor.parser = (document, file) => {
    // The parser's offsets do not count a byte order mark.
    paths = Array.from(document.replace(/^\uFEFF/u, "").matchAll(WINDOWS_PATH), (match) => [match.index, match.index + match[0].length] as const);
    return parse.call(processor, document, file);
  };
  const inPath = (from: number, to: number): boolean => paths.some(([start, end]) => from >= start && to < end);
  const data = processor.data();
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      // A backslash that ends a line inside a path stays, and so does the line break.
      hardBreakEscape(this: CompileContext, token: Token) {
        if (inPath(token.start.offset, token.start.offset)) this.stack.at(-1)?.children?.push({ type: "text", value: "\\" });
        this.enter({ type: "break" }, token);
      },
    },
    exit: {
      // Replaces the parser's own handler. The escaped character must be in the path too, so `\|` in a table stays protected.
      characterEscapeValue(this: CompileContext, token: Token & { readonly end: unknown }) {
        const node = this.stack.pop()!;
        const escaped = token.start.offset;
        node.value += `${inPath(escaped - 1, escaped) ? "\\" : ""}${this.sliceSerialize(token)}`;
        node.position!.end = { ...(token.end as object) };
      },
    },
  });
}
