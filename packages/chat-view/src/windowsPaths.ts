// A drive path or a \\server\share path, which never goes over `](`. It goes on over a space only when the spaced
// name ends in a backslash before a letter or digit: a Markdown escape never does, so prose is not pulled in.
const WINDOWS_PATH = /(?:(?<![A-Za-z0-9])[A-Za-z]:\\|(?<!\\)\\\\[^\\\s<>"|]+\\)(?:(?!\]\()[^\s<>"|])*(?:(?: +(?:(?!\]\()[^\\\s<>:"|?*])+)+(?=\\[\p{L}\p{N}])(?:(?!\]\()[^\s<>"|])*)*/gu;
// What may follow an underscore that closes Markdown around a path, such as `__C:\dir\file__.`
const CLOSING_UNDERSCORES = /^_*[)\]}.,;:!?*'`]*$/u;

interface Token {
  readonly start: { readonly offset: number };
}

interface CompileContext {
  readonly stack: Array<{ value?: string; children?: unknown[]; position?: { end?: unknown } }>;
  sliceSerialize(token: Token): string;
  enter(node: { type: "break" }, token: Token): void;
}

interface TokenizeContext {
  now(): { readonly offset: number };
}

interface Effects {
  enter(type: "data"): void;
  consume(code: number | null): void;
  exit(type: "data"): void;
}

type State = (code: number | null) => unknown;

interface Processor {
  parser?: (document: string, file: unknown) => unknown;
  data(): { fromMarkdownExtensions?: unknown[]; micromarkExtensions?: unknown[] };
}

/**
 * A remark plugin: Markdown drops a backslash before punctuation and reads underscores as emphasis,
 * both of which break a Windows path in plain text. Inside a path the text stays as written.
 */
export function remarkWindowsPaths(this: unknown): void {
  const processor = this as Processor;
  const parse = processor.parser;
  if (parse === undefined) return;
  let source = "";
  let paths: Array<readonly [start: number, end: number]> = [];
  processor.parser = (document, file) => {
    // The parser's offsets do not count a byte order mark.
    source = document.replace(/^\uFEFF/u, "");
    paths = Array.from(source.matchAll(WINDOWS_PATH), (match) => [match.index, match.index + match[0].length] as const);
    return parse.call(processor, document, file);
  };
  /** The path holding both offsets. The paths are in order, and the parser backtracks, so this uses binary search. */
  const pathAt = (from: number, to: number): readonly [start: number, end: number] | undefined => {
    let low = 0;
    let high = paths.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (paths[middle]![1] <= from) low = middle + 1;
      else high = middle;
    }
    const path = paths[low];
    return path !== undefined && from >= path[0] && to < path[1] ? path : undefined;
  };
  const data = processor.data();
  (data.micromarkExtensions ??= []).push({
    text: {
      // An underscore inside a path is a plain character, except one that may close emphasis around the path.
      [95]: {
        tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
          return (code) => {
            const { offset } = this.now();
            const path = pathAt(offset, offset);
            if (path === undefined || CLOSING_UNDERSCORES.test(source.slice(offset, path[1]))) return nok(code);
            effects.enter("data");
            effects.consume(code);
            effects.exit("data");
            return ok;
          };
        },
      },
    },
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      // A backslash that ends a line inside a path stays, and so does the line break.
      hardBreakEscape(this: CompileContext, token: Token) {
        if (pathAt(token.start.offset, token.start.offset)) this.stack.at(-1)?.children?.push({ type: "text", value: "\\" });
        this.enter({ type: "break" }, token);
      },
    },
    exit: {
      // Replaces the parser's own handler. The escaped character must be in the path too, so `\|` in a table stays protected.
      characterEscapeValue(this: CompileContext, token: Token & { readonly end: unknown }) {
        const node = this.stack.pop()!;
        const escaped = token.start.offset;
        node.value += `${pathAt(escaped - 1, escaped) ? "\\" : ""}${this.sliceSerialize(token)}`;
        node.position!.end = { ...(token.end as object) };
      },
    },
  });
}
