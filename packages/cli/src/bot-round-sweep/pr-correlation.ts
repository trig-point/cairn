function prTokenPattern(prText: string): RegExp {
  return new RegExp(
    `(?:#${prText}(?![0-9])|(?:^|[^A-Za-z0-9])pr-?${prText}(?![0-9])|(?:refs|https://github\\.com/[^/]+/[^/]+)/pull/${prText}(?![0-9])(?:[/?#]|$))`,
  );
}

function roundKeyStrings(roundKey: string): string[] {
  try {
    const parsed: unknown = JSON.parse(roundKey);
    return Array.isArray(parsed) ? parsed.filter((part): part is string => typeof part === "string") : [];
  } catch {
    return [];
  }
}

function boundCorrelation(value: string): RegExpExecArray | null {
  return /^pr:([1-9][0-9]*)(?::run:([\s\S]+))?$/u.exec(value);
}

export const prCorrelationParser = {
  parse(value: string, pr: number): "pr-literal" | "slug" | null {
    const bound = boundCorrelation(value);
    if (bound !== null) return bound[1] === String(pr) ? "pr-literal" : null;
    if (value === `pr:${pr}`) return "pr-literal";
    return prTokenPattern(String(pr)).test(value) ? "slug" : null;
  },

  roundKeyContainsPr(roundKeyValue: string, pr: number): boolean {
    return roundKeyStrings(roundKeyValue).some((part) => prCorrelationParser.parse(part, pr) !== null);
  },
};
