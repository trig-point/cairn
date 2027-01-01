import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { CAIRN_SOURCE_REPOSITORY, cairnCommandWords, GITHUB_WEB_ORIGIN } from "@cairn/contract";
import { CAIRN_COMMAND_GROUPS, CAIRN_COMMANDS, CAIRN_COMMANDS_WITHOUT_OPERANDS, CAIRN_GUIDE_TERMS, CAIRN_ITSELF, type CommandHelp, type CommandReference } from "@cairn/contract/command-help";

export type CairnAnswer = Readonly<{ definition: string; learnMoreUrl: string; learnMoreLabel: string }>;

const NOT_A_COMMAND: CommandHelp = [`Not a ${PRODUCT_NAME} command.`, "README.md"];
const answer = ([definition, page]: CommandHelp | CommandReference): CairnAnswer => ({
  definition,
  learnMoreUrl: `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/docs/wiki/${page}`,
  learnMoreLabel: `Open in the ${PRODUCT_NAME} guide`,
});

/** What Cairn itself says about one of its commands or words; undefined for every other term. */
export function cairnAnswer(term: string): CairnAnswer | undefined {
  const explained = CAIRN_GUIDE_TERMS.get(term.trim());
  if (explained !== undefined) return answer(explained);
  const [program, ...named] = cairnCommandWords(term) ?? [];
  if (program === undefined) return undefined;
  if (named.length === 0) return answer(CAIRN_ITSELF);
  for (let length = named.length; length > 0; length -= 1) {
    const path = named.slice(0, length).join(" ");
    const group = CAIRN_COMMAND_GROUPS.get(path);
    const command = CAIRN_COMMANDS.get(path) ?? group;
    if (command === undefined) continue;
    // A word behind a command that takes none, such as a mistyped subcommand, names nothing.
    const refused = length < named.length && (group !== undefined || CAIRN_COMMANDS_WITHOUT_OPERANDS.has(path));
    return answer(refused ? NOT_A_COMMAND : command);
  }
  return answer(NOT_A_COMMAND);
}
