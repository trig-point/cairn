import { parse } from "yaml";
import { changedLines, GENERATED, TEST, type ChangedFile } from "./diff-facts.ts";
import { generalRiskEntries, matchesEntry, RISK_MAP_PATH, type RiskMap, type RiskMapEntry, type RiskMapProblem } from "./risk-map.ts";

/** Changing the numbers, the seats or a rule needs a new version. */
export const RISK_RULES = {
  version: 2,
  noneBelow: 0.05,
  fullFromDangerous: 0.3,
  fullFrom: 0.4,
  quickSeats: ["codex-gpt-6.2-sol", "sonnet", "conventions"],
} as const;

export type ReviewedFile = ChangedFile & Readonly<{ link?: boolean; modeChanged?: boolean }>;
export type ReviewLevel = "none" | "quick" | "full" | "could-not-decide";
type Unread = "unread-change" | "unread-base" | "unread-store" | "unread-workflows" | "map-unreadable" | RiskMapProblem;
export type ReviewReason = Unread | "auth-place" | "permission-place" | "harmless-text" | "score-full" | "map-changed" |
  "dangerous-place" | "build-file" | "test-removed" | "no-line-counts" | "link" | "mode-change" | "instruction-file" |
  "no-map" | "no-recent-round" | "production-file" | "very-low-score" | "no-pr-workflow" | "workflow-not-parsed" | "ordinary";

export type DecideInput = Readonly<{
  files: readonly ReviewedFile[];
  score?: number | undefined;
  /** A round of another pull request of this repository in the last 60 days. */
  recentRound?: boolean | undefined;
  /** Absent means the repository has no map, unless `unread` says it could not be read. */
  map?: RiskMap | undefined;
  /** The text of each workflow at the merge base. */
  workflows?: readonly string[] | undefined;
  unread?: readonly Unread[] | undefined;
}>;

export type ReviewDecision = Readonly<{
  level: ReviewLevel;
  reasons: readonly ReviewReason[];
  places: readonly Readonly<{ path: string; kind: RiskMapEntry["kind"]; reason: string }>[];
  rulesVersion: number;
}>;

const NEVER_HARMLESS = /(^|\/)(skills|commands|agents|hooks|rules|prompts)\/|((^|\/)(AGENTS|CLAUDE|GEMINI|MUSE|SKILL)(\.[^/]*)?|-with-an-agent)\.md$/i;
// Tools read their instructions from folders such as .github and .agents.
const DOT_FOLDER = /(^|\/)\.[^/]*\//;
const HARMLESS = /\.mdx?$|(^|\/)(docs|plans|openspec)\/.*\.txt$|(^|\/)(README|CHANGELOG|LICENSE|LICENCE|NOTICE|CONTRIBUTING|AUTHORS)(\.txt)?$/i;
// Not .svg, which can carry a script.
const PICTURE = /(^|\/)docs\/.*\.(png|jpe?g|gif|webp|avif)$/i;
// A picture inside an app or a package ships with it.
const SHIPPED = /(^|\/)(apps|packages)\//i;
const CHANGE_MARKER = /^openspec\/changes\/(.*\/)?\.openspec\.yaml$/;

// A helper or fixture in a test folder can be what CI runs, so only a test's own file name makes it one.
const TEST_FILE = /(^|\/)[^/.][^/]*\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go|rs|rb)$/i;
// A guard reads files in a fixture folder as its input, whatever they are named.
const FIXTURE_FOLDER = /fixture[^/]*\//i;
const namedAsTest = (path: string) => TEST_FILE.test(path) && !FIXTURE_FOLDER.test(path);
const isTest = (path: string) => TEST.test(path) || TEST_FILE.test(path);

const pathsOf = (file: ReviewedFile) => [file.filename, ...(file.previousFilename === undefined ? [] : [file.previousFilename])];

/** A picture of the documentation: text to these rules, although GitHub counts no lines for it. */
const isDocsPicture = (file: ReviewedFile) => !file.link && !file.submodule && !file.modeChanged &&
  pathsOf(file).every((path) => PICTURE.test(path) && !SHIPPED.test(path));

export function harmlessPath(path: string, entries: readonly RiskMapEntry[], pictures: ReadonlySet<string>): boolean {
  if (CHANGE_MARKER.test(path)) return true;
  if (NEVER_HARMLESS.test(path) || DOT_FOLDER.test(path) || !(HARMLESS.test(path) || pictures.has(path))) return false;
  // A build file inside a docs folder is still a build file.
  return !entries.some((entry) => entry.kind === "ci" && matchesEntry(path, entry));
}

function events(text: string): { names: unknown[] } | { cause: unknown } {
  try {
    const on = (parse(text) as { on?: unknown } | null)?.on;
    return { names: typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}) };
  } catch (error) {
    return { cause: error };
  }
}

function prWorkflow(texts: readonly string[]): "found" | "none" | "not-parsed" {
  const read = texts.map(events);
  if (read.some((workflow) => "cause" in workflow)) return "not-parsed";
  const onPulls = read.some((workflow) => "names" in workflow &&
    workflow.names.some((name) => name === "pull_request" || name === "pull_request_target"));
  return onPulls ? "found" : "none";
}

/** The fixed rules. The first that matches gives the level; every reason that holds is listed. */
export function decideReview(input: DecideInput): ReviewDecision {
  const { files, score, map, unread = [] } = input;
  const entries = map?.hardFlags ?? generalRiskEntries;
  const paths = files.flatMap(pathsOf);
  const pictures = new Set(files.filter(isDocsPicture).flatMap(pathsOf));
  const harmlessPaths = new Set(paths.filter((path) => harmlessPath(path, entries, pictures)));
  const places = paths.flatMap((path) => {
    // Tests, harmless text and generated files hold no dangerous place; a build file counts even among them.
    const holdsPlaces = !harmlessPaths.has(path) && !TEST.test(path) && !GENERATED.test(path);
    return entries
      .filter((entry) => (entry.kind === "ci" ? !CHANGE_MARKER.test(path) : holdsPlaces) && matchesEntry(path, entry))
      .map(({ kind, reason }) => ({ path, kind, reason }));
  });
  const has = (...kinds: RiskMapEntry["kind"][]) => places.some((place) => kinds.includes(place.kind));
  const workflow = input.workflows === undefined ? "unread" : prWorkflow(input.workflows);
  const lineless = files.some((file) => file.submodule === true || (changedLines(file) === 0 && !isDocsPicture(file)));
  const link = files.some((file) => file.link === true);
  const modeChange = files.some((file) => file.modeChanged === true);
  const code = !paths.every((path) => harmlessPaths.has(path));
  const harmless = files.length > 0 && !code && !lineless && !link && !modeChange;
  const dangerous = has("data", "concurrency", "money");
  const veryLow = score !== undefined && score < RISK_RULES.noneBelow;

  // The map is read from the base, and without it the earlier names of the history are missing.
  const mapKnown = !unread.some((input) => input === "unread-base" || input.startsWith("map-"));

  const holds = (rows: readonly (readonly [boolean, ReviewReason])[]) => rows.flatMap(([held, reason]) => held ? [reason] : []);
  const signIn = holds([[has("auth"), "auth-place"], [has("permission"), "permission-place"]]);
  const full = holds([
    [score !== undefined && score >= RISK_RULES.fullFrom, "score-full"],
    [paths.includes(RISK_MAP_PATH), "map-changed"],
  ]);
  const atLeastQuick = holds([
    [has("ci"), "build-file"],
    [files.some((file) => (file.status === "removed" && isTest(file.filename)) ||
      (file.previousFilename !== undefined && isTest(file.previousFilename) && !isTest(file.filename))), "test-removed"],
    [lineless, "no-line-counts"],
    [link, "link"],
    [modeChange, "mode-change"],
    [paths.some((path) => NEVER_HARMLESS.test(path)), "instruction-file"],
    [code && map === undefined && mapKnown, "no-map"],
    [code && input.recentRound !== true && mapKnown && !unread.includes("unread-store"), "no-recent-round"],
    [paths.some((path) => !harmlessPaths.has(path) && !namedAsTest(path)), "production-file"],
  ]);
  const low = holds([
    [veryLow && workflow === "found", "very-low-score"],
    [veryLow && workflow === "none", "no-pr-workflow"],
    [veryLow && workflow === "not-parsed", "workflow-not-parsed"],
  ]);
  const reasons: ReviewReason[] = [
    ...unread, ...signIn, ...(harmless && mapKnown ? ["harmless-text" as const] : []), ...full,
    ...(dangerous ? ["dangerous-place" as const] : []), ...atLeastQuick, ...low,
  ];

  const level = (): ReviewLevel => {
    if (unread.length > 0 || score === undefined) return "could-not-decide";
    if (signIn.length > 0) return "full";
    if (harmless) return "none";
    if (full.length > 0 || (dangerous && score >= RISK_RULES.fullFromDangerous)) return "full";
    if (dangerous || atLeastQuick.length > 0) return "quick";
    return veryLow && workflow === "found" ? "none" : "quick";
  };
  return { level: level(), reasons: reasons.length > 0 ? reasons : ["ordinary"], places, rulesVersion: RISK_RULES.version };
}
