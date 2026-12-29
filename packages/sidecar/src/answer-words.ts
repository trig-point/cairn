import { quoteStandsIn, type ReceiptCheck } from "@cairn/contract";
import { holdsKey } from "@cairn/corpus-core/secret-shapes";

/** The page sends the clicked option and the typed part as "option: typed". */
export function typedPart(answer: string, option: string): string {
  if (answer === option) return "";
  return answer.startsWith(`${option}: `) ? answer.slice(option.length + 2) : answer;
}

function answerResult(words: string, answer: string, option: string | null | undefined): ReceiptCheck {
  if (option === undefined) return quoteStandsIn(words, answer) ? { result: "found", how: "not-known" } : { result: "not-in-words" };
  if (quoteStandsIn(words, option === null ? answer : typedPart(answer, option))) return { result: "found", how: "said" };
  // A quote of the whole answer holds words that were only clicked.
  const chosen = option !== null && (quoteStandsIn(words, option) || quoteStandsIn(words, answer));
  return chosen ? { result: "found", how: "chosen" } : { result: "not-in-words" };
}

/** The result for words quoted from an answered question, whose texts are not compared if one holds a key. */
export function answeredCheck(words: string, { question, answer, option }: Readonly<{ question: string; answer: string; option: string | null | undefined }>): ReceiptCheck {
  return holdsKey(answer) || holdsKey(question) ? { result: "unreadable", reason: "key" } : answerResult(words, answer, option);
}
