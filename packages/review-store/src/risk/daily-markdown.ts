import { GITHUB_WEB_ORIGIN } from "@cairn/contract";
import { missedByQuick, quickSeatMissing, ranFull, RISK_REPLAY, type Change, type RiskDaily } from "./daily.ts";
import { SCORE_VERSION } from "./score.ts";
import { RISK_RULES, type ReviewReason } from "./decide.ts";

const WHY: Readonly<Record<ReviewReason, string>> = {
  "auth-place": "touches sign-in or keys", "permission-place": "touches permissions", "harmless-text": "only text",
  "score-full": "large or in often-changed files", "map-changed": "changes the list of dangerous places",
  "dangerous-place": "touches data, money or work that runs side by side", "build-file": "touches the build or CI",
  "test-removed": "removes a test", "no-line-counts": "line counts are missing", link: "changes a link",
  "mode-change": "changes a file's rights", "instruction-file": "changes instructions for agents",
  "no-map": "this repository has no list of dangerous places", "no-recent-round": "no other review here in 60 days",
  "production-file": "changes code that ships, nothing else stands out", "very-low-score": "very small and far from anything risky",
  "no-pr-workflow": "no CI on pull requests", "workflow-not-parsed": "a CI file can't be read", ordinary: "ordinary change",
  "unread-change": "its files could not be read", "unread-base": "the base could not be read",
  "unread-store": "the review history could not be read", "unread-workflows": "the CI files could not be read",
  "map-unreadable": "the list of dangerous places could not be read", "map-invalid": "the list of dangerous places is invalid",
  "map-not-json": "the list of dangerous places is not valid JSON", "map-lacks-general-entry": "the list of dangerous places lacks a general entry",
};

const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const cell = (text: string) => text.replaceAll(/\s+/gu, " ").replaceAll("|", "\\|");
const KIND = new Map([["auth", "sign-in or keys"], ["permission", "permissions"], ["ci", "build or CI"], ["data", "stored data"],
  ["concurrency", "work that runs side by side"], ["money", "money"]]);
const HOLDS = new Map([["auth-place", ["auth"]], ["permission-place", ["permission"]],
  ["dangerous-place", ["data", "concurrency", "money"]], ["build-file", ["ci"]]]);
const short = (repository: string) => repository.replace(/^(trig-point|mhaslinsky)\//u, "");
const link = (change: Change) => `[${short(change.repository)}#${change.pr}](${GITHUB_WEB_ORIGIN}/${change.repository}/pull/${change.pr})`;
const named = (change: Change) => `**${change.number ?? "no number"}** ${link(change)}`;
const levelName = (change: Change) => change.level === "could-not-decide" ? "not decided" : change.level === "missing" ? "no answer" : change.level;

function reason(code: string, places: NonNullable<Change["answer"]>["answer"]["places"]): string {
  const place = places?.find((held) => HOLDS.get(code)?.includes(held.kind));
  if (place === undefined) return WHY[code as ReviewReason] ?? code;
  return `touches ${KIND.get(place.kind) ?? place.kind} (${place.path.split("/").at(-1)})`;
}

function why(change: Change): string {
  if (change.answer === undefined) return "no answer was recorded";
  const { reasons, score, places, fromHead } = change.answer.answer;
  const shown = reasons.filter((code) => code !== "production-file" || reasons.length === 1).slice(0, 3);
  const text = shown.map((code) => reason(code, places)).join("; ") || "no reason given";
  return (score === undefined ? text : `${text}; score ${score.toFixed(2)}`) + (fromHead ? "; read at the pull request's present head" : "");
}

function found(change: Change): string {
  const [first, ...rest] = change.rounds;
  if (first === undefined) return "its review isn't recorded";
  const later = rest.reduce((total, round) => total + round.serious.length, 0);
  const counted = first.found === 0 ? "nothing" : `${first.found} finding${first.found === 1 ? "" : "s"}, ${first.serious.length} serious`;
  return `${ranFull(first) ? "full" : "quick"} panel: ${counted}${later ? `; a later round: ${later} serious` : ""}`;
}

function seriousLine(change: Change): string {
  const shown = change.shown!;
  const later = change.rounds[0]!.serious.includes(shown) ? "" : ", only in a later round";
  return `${named(change)}, ${levelName(change)}: ${shown.text} (found by ${shown.by.join(", ")}${later})`;
}

function outcomes(risk: RiskDaily): string[] {
  const rows = (["none", "quick", "full", "could-not-decide", "missing"] as const).flatMap((level) => {
    const own = risk.day.filter((change) => change.level === level);
    if (own.length === 0) return [];
    const looks = [...Map.groupBy(own, (change) => change.look)].map(([look, alike]) => `${alike.length} ${look}`);
    return [`| ${levelName(own[0]!)} | ${own.length} | ${looks.join("; ")} |`];
  });
  return rows.length === 0 ? [] : ["", "| Chosen | Changes | Looking back |", "|---|---|---|", ...rows];
}

const rest = (more: number) => more === 0 ? [] : [`and ${more} more`];

const list = (title: string, lines: readonly string[], empty: string) =>
  ["", `### ${title}`, "", ...lines.length === 0 ? [empty] : lines.map((line) => `- ${line}`)];

function countLines(risk: RiskDaily): string[] {
  const share = (levels: RiskDaily["levels"], level: "none" | "quick" | "full") => {
    const decided = levels.none + levels.quick + levels.full;
    return decided === 0 ? "no answers" : `${levels[level]} (${Math.round(100 * levels[level] / decided)}%)`;
  };
  const row = (title: string, levels: RiskDaily["levels"]) => `| ${title} | ${share(levels, "none")} | ${share(levels, "quick")} | ${share(levels, "full")} | ` +
    `${levels.unread} | ${levels.missing} | ${levels.atPanelStart} / ${levels.atRecording} | ${levels.medianLines ?? "none"} |`;
  return ["", "| | none | quick | full | Unread | Missing | Asked at panel start / recording | Median changed lines |",
    "|---|---|---|---|---|---|---|---|", row("This day", risk.levels), row("All days", risk.allLevels),
    `| Replay of Dec 1 to 27, score version ${RISK_REPLAY.scoreVersion}${SCORE_VERSION === RISK_REPLAY.scoreVersion ? "" : ", an older score"} | ` +
    `${RISK_REPLAY.none}% | ${RISK_REPLAY.quick}% | ${RISK_REPLAY.full}% | | | | |`,
    "", `Changes to code at "none" with nothing serious found: ${risk.asking.count} of ${risk.asking.of}.` +
    (risk.asking.reset ? ` The count went back to zero at ${risk.asking.reset.number ?? link(risk.asking.reset)}.` : "")];
}

function ranLines(risk: RiskDaily): string[] {
  return (["none", "quick", "full"] as const).map((level) => {
    const own = risk.day.filter((change) => change.level === level);
    const full = own.filter((change) => change.rounds[0] && ranFull(change.rounds[0])).length;
    const none = own.filter((change) => change.rounds.length === 0).length;
    return `Chosen ${level}: ${own.length}. A full panel ran on ${full}, a quick one on ${own.length - full - none}, none recorded on ${none}.`;
  });
}

function missedLines(risk: RiskDaily): string[] {
  return risk.day.flatMap((change) => {
    const first = change.rounds[0];
    if (first === undefined || quickSeatMissing(first)) return [];
    return first.serious.filter((finding) => finding.accepted && missedByQuick(first, finding))
      .map((finding) => `${named(change)}: ${finding.text} (found by ${finding.by.join(", ")})`);
  });
}

function shortRounds(risk: RiskDaily): string[] {
  return risk.day.flatMap((change) => change.rounds.filter((round) => round.reviewed.length < round.selected)
    .map((round) => `${named(change)}: ${round.selected} seats selected by ${cell(round.label)}, ${round.reviewed.length} finished`));
}

function unreviewed(risk: RiskDaily): string[] {
  const numbers = risk.day.filter((change) => change.rounds.length === 0).map((change) => change.number ?? change.pr);
  return numbers.length === 0 ? [] : ["", `No review is recorded for: ${numbers.join(", ")}.`];
}

/** The daily report's part about the risk decisions. */
export function riskMarkdown(risk: RiskDaily | "unreadable"): string[] {
  const head = ["", "## Risk decisions", ""];
  if (risk === "unreadable") return [...head, "The risk decisions could not be read from the review store."];
  if (risk.recorded === 0) return [...head, "No risk decisions are recorded."];
  const called = new Set(risk.day.filter((change) => change.numbers.some((number) => risk.calledWrong.has(number))));
  return [...head, "The risk service looks at a change before review and chooses: no review, a quick one (three reviewers), or the full panel. " +
    "So far it only logs its choice. Every review ran as before, and nothing was skipped.", "",
    `Quick seats, rules version ${RISK_RULES.version}: ${RISK_RULES.quickSeats.join(", ")}.`, ...countLines(risk), ...outcomes(risk),
    ...list("Look at these first: too little, all days", [...risk.tooLittle.listed.map(seriousLine), ...rest(risk.tooLittle.more)], "None."),
    ...list("Could not decide, all days", [
      ...risk.undecided.listed.map((change) => `${named(change)}: ${why(change)}`), ...rest(risk.undecided.more),
      ...risk.unreadable.listed.length === 0 ? [] : [`This computer can't read the repository of: ${[
        ...risk.unreadable.listed.map((change) => change.number ?? change.pr), ...rest(risk.unreadable.more)].join(", ")}`],
    ], "None."),
    ...list("Called wrong", [...risk.wrong.listed.map((call) =>
      `**${call.number}** ${call.change ? link(call.change) : ""} should have been ${call.level}: "${cell(call.words)}"`), ...rest(risk.wrong.more)],
    "None. To call one wrong, say its number and what it should have been."),
    ...list("Found only by the full panel, this day", missedLines(risk), "None."),
    ...list("Fewer seats finished than selected, this day", shortRounds(risk), "None."),
    ...list("What really ran, this day", ranLines(risk), "None."),
    "", "### Every change of the day", "",
    ...risk.day.length === 0 ? ["No change got its first review on this day."]
      : ["| No. | Change | Chosen | Why | What the review found | Looking back |", "|---|---|---|---|---|---|",
        ...risk.day.map((change) => `| ${change.number ?? ""} | ${link(change)}, ${eastern.format(change.at)} ET | ${levelName(change)} | ` +
          `${cell(why(change))} | ${found(change)} | ${called.has(change) ? "called WRONG" : change.look} |`)],
    ...unreviewed(risk),
  ];
}
