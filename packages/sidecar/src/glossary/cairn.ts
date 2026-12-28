import { CAIRN_PROGRAMS, CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract";
import { CAIRN_COMMAND_GROUPS, CAIRN_COMMANDS, CAIRN_GUIDE_TERMS, CAIRN_ITSELF, type CommandHelp } from "@cairn/contract/command-help";

export type CairnAnswer = Readonly<{ definition: string; learnMoreUrl: string; learnMoreLabel: string }>;

const NOT_A_COMMAND: CommandHelp = ["Not a Cairn command.", "README.md"];

const answer = ([definition, page]: CommandHelp): CairnAnswer => ({
  definition,
  learnMoreUrl: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/docs/wiki/${page}`,
  learnMoreLabel: "Open in the Cairn guide",
});

/** What Cairn itself says about one of its commands or words; undefined for every other term. */
export function cairnAnswer(term: string): CairnAnswer | undefined {
  const explained = CAIRN_GUIDE_TERMS.get(term.trim());
  if (explained !== undefined) return answer(explained);
  const [program, ...words] = term.trim().split(/\s+/u);
  if (program === undefined || !CAIRN_PROGRAMS.includes(program)) return undefined;
  if (words.length === 0 || words[0]?.startsWith("-") === true) return answer(CAIRN_ITSELF);
  for (let length = words.length; length > 0; length -= 1) {
    const path = words.slice(0, length).join(" ");
    const command = CAIRN_COMMANDS.get(path);
    if (command !== undefined) return answer(command);
    const group = CAIRN_COMMAND_GROUPS.get(path);
    // A group answers for itself and its flags; another word behind it names a command Cairn lacks.
    if (group !== undefined && (words[length]?.startsWith("-") ?? true)) return answer(group);
  }
  return answer(NOT_A_COMMAND);
}
