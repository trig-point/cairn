import { processReleaseBuild } from "@cairn/contract/config";
import { GUIDES, guideList, guideWithVersion } from "@cairn/contract/guides";

export const GUIDE_USAGE = "  cairn guide [name]";

/** `cairn guide`: the text an agent's `guide_read` gets, or the list of guides. */
export function runGuideCommand(
  args: readonly string[],
  print: (line: string) => void,
  warn: (line: string) => void,
  build: string = processReleaseBuild(),
): number {
  const [name] = args;
  if (args.length === 0 || (args.length === 1 && name === "--help")) {
    print(`${GUIDE_USAGE}\n\n${guideList()}`);
    return 0;
  }
  const guide = args.length === 1 ? GUIDES.find(candidate => candidate.name === name) : undefined;
  if (guide === undefined) {
    warn(`Unknown guide. Guides:\n${guideList()}`);
    return 2;
  }
  print(guideWithVersion(guide, build).trimEnd());
  return 0;
}
