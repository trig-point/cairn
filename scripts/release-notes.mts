/** Release notes for a user, built from each pull request's `Release note:` line and changed files. */

/** The only HTML in a release body; the public release page lets exactly these through. */
export const INTERNAL_OPEN = "<details>\n<summary>Changes with nothing new for users</summary>";
export const INTERNAL_CLOSE = "</details>";

/** A pull request with no `Release note:` line is internal when every file it changes matches one of these. */
const INTERNAL_PATHS = [
  // The excepted files are the installer that people run and a published guide.
  /^(?:ci|\.github|openspec|\.cairn|packages\/journeys)\//u,
  /^scripts\/(?!(?:bootstrap-tools|bootstrap-checkout|archive-names|main-module)\.mts$)/u,
  /^docs\/(?!wiki\/|install-with-an-agent\.md$)/u,
  /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|test-fixtures|__config_guard_fixtures__)\//u,
  /\.(?:test|spec)\.[^/]+$/u,
  /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/u,
];
const BATCH = 40;
const TEXT_LIMIT = 200;
const SECTIONS = [["action", "What you have to do"], ["new", "New"], ["changed", "Changed"], ["fixed", "Fixed"]] as const;
type Kind = typeof SECTIONS[number][0];

export type ListedPull = { number: number; title: string };
type Answer = { body: string | null; changedFiles: number; files: { nodes: { path: string }[] } };

function readNoteLines(body: string): { notes: { kind: Kind; text: string }[]; none: boolean; wrong: boolean } {
  const notes: { kind: Kind; text: string }[] = [];
  let none = false;
  let wrong = false;
  // The template keeps its examples in a comment.
  const visible = body.replace(/^ {0,3}<!--[\s\S]*?-->/gmu, "");
  for (const line of visible.split(/\r\n|\r|\n/u)) {
    const attempt = /^ {0,3}(?:[-*] +)?(?:\*\*)?release[ -]?notes?(?:\*\*)? *:(?:\*\*)?(.*)$/iu.exec(line);
    if (!attempt) continue;
    const value = attempt[1]!.trim();
    // The template's own line, left as it was.
    if (value === "<kind>: <text>") continue;
    const note = /^(action|new|changed|fixed) *:\s*(\S.*)$/iu.exec(value);
    if (note) notes.push({ kind: note[1]!.toLowerCase() as Kind, text: note[2]! });
    else if (/^none\.?$/iu.test(value)) none = true;
    else wrong = true;
  }
  return { notes, none, wrong };
}

/** Somebody's words as one line of plain text: no HTML, and no link, mention or reference that works. */
function plainText(raw: string): string {
  const characters = [...raw.replace(/^(?:feat|fix|refactor|perf|test|docs|chore|ci|build|style|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?:\s*/u, "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/[([]?\bCAI-\d+\b[)\]]?:?/giu, "").replace(/\s+/gu, " ").trim()];
  const line = characters.length > TEXT_LIMIT ? characters.slice(0, TEXT_LIMIT).join("").trimEnd() + "…" : characters.join("");
  // Code spans stay: GitHub links and mentions nothing inside them.
  return line.split(/(`[^`]+`)/u).map((part, index) => index % 2 === 1 ? part : part
    .replaceAll("&", "&amp;").replace(/[\\`*_[\]|~!]/gu, String.raw`\$&`).replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[@#]/gu, "$&\u2060").replaceAll("://", ":\u2060//").replace(/www(?=\.)/giu, "$&\u2060").replace(/\bGH(?=-\d)/giu, "$&\u2060")).join("");
}

/** Reads many pull requests in each request. A pull request with no usable answer is missing from the map. */
function readPulls(pulls: readonly ListedPull[], repository: string, command: (args: string[]) => string) {
  const [owner, name] = repository.split("/");
  const answers = new Map<number, Answer>();
  let failure: unknown;
  for (let start = 0; start < pulls.length; start += BATCH) {
    const batch = pulls.slice(start, start + BATCH);
    const fields = batch.map(pull => `p${pull.number}: pullRequest(number: ${pull.number}) { body changedFiles files(first: 100) { nodes { path } } }`);
    // One more try: a request that fails once often answers the next time.
    for (let attempt = 1; attempt <= 2; attempt += 1) try {
      const reply = JSON.parse(command(["api", "graphql", "-f", `query=query { repository(owner: "${owner}", name: "${name}") { ${fields.join(" ")} } }`])) as
        { data?: { repository?: Record<string, Answer | null> } };
      for (const pull of batch) {
        const answer = reply.data?.repository?.["p" + pull.number];
        if (Array.isArray(answer?.files?.nodes)) answers.set(pull.number, answer);
      }
      break;
    } catch (error) {
      if (attempt === 2) failure = error;
    }
  }
  return { answers, failure };
}

type Entries = Record<Kind | "other" | "internal", string[]>;

/** Puts one pull request under its headings. Returns why its own line or files could not be used. */
function sortPull({ number, title }: ListedPull, answer: Answer | undefined, webRoot: string, entries: Entries): string | undefined {
  const link = `[#${number}](${webRoot}/pull/${number})`;
  const titled = `- ${plainText(title)} (${link})`;
  if (answer === undefined) {
    entries.other.push(titled);
    return "no answer";
  }
  const { notes, none, wrong } = readNoteLines(answer.body ?? "");
  const paths = answer.files.nodes.map(file => file.path);
  const allRead = answer.changedFiles <= paths.length;
  const internal = allRead && paths.length > 0 && paths.every(path => INTERNAL_PATHS.some(pattern => pattern.test(path)));
  for (const note of notes) entries[note.kind].push(`- ${plainText(note.text)} (${link})`);
  if (wrong) {
    entries.other.push(titled);
    return "wrong Release note line";
  }
  if (notes.length > 0) return undefined;
  if (internal || none) {
    entries.internal.push(titled);
    return undefined;
  }
  entries.other.push(titled);
  return allRead ? undefined : `more than ${paths.length} files`;
}

/** Returns undefined when no pull request could be read, so the caller keeps GitHub's own list. */
export function userNotes(pulls: readonly ListedPull[], { repository, webRoot, compare, command, report }: {
  repository: string; webRoot: string; compare: { label: string; url: string };
  command: (args: string[]) => string; report: (line: string) => void;
}): string | undefined {
  const { answers, failure } = readPulls(pulls, repository, command);
  const why = failure === undefined ? "" : " " + (failure as Error).message.replace(/\s+/gu, " ");
  if (answers.size === 0) {
    report("Release notes: no pull request could be read, so the notes list GitHub's titles." + why);
    return undefined;
  }
  const entries: Entries = { action: [], new: [], changed: [], fixed: [], other: [], internal: [] };
  const problems: string[] = [];
  for (const pull of pulls) {
    const problem = sortPull(pull, answers.get(pull.number), webRoot, entries);
    if (problem !== undefined) problems.push(`#${pull.number} (${problem})`);
  }
  if (problems.length > 0) report(`Release notes: listed under Other changes in the product: ${problems.join(", ")}.${why}`);
  const sections = [...SECTIONS, ["other", "Other changes in the product"] as const].flatMap(([key, heading]) =>
    entries[key].length === 0 ? [] : [`### ${heading}\n\n${entries[key].join("\n")}`]);
  const folded = [INTERNAL_OPEN, ...entries.internal.length === 0 ? [] : [entries.internal.join("\n")],
    `Every change on GitHub: [${compare.label}](${compare.url})`, INTERNAL_CLOSE].join("\n\n");
  return [...sections.length === 0 ? ["No changes for users."] : sections, folded].join("\n\n");
}
