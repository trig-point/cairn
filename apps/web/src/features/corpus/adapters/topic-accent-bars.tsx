// C37.2, left-edge accent bar strip for a doc row.
//
// Renders an 11 px-wide slot (3 px bar + 1 px gap × 3) that left-aligns the
// row's topic-color identity. Up to 3 bars; each maps a palette key to its
// --topic-<key> token via topicColorVar.
//
// Empty slot mode (`colors = []`): renders the 11 px reserved space so the
// rest of the row chrome stays column-aligned across rows in a list that
// has at least one colored doc (the AidbView caller decides whether to
// invoke this component for empty rows, per Q3 "list-conditional slot").
//
// Topic-detail surface passes a single-element array, same component,
// natural rendering, no special case.

import {topicColorVar} from "./topic-color.ts";

const SLOT_WIDTH_PX = 11; // 3 bars × 3 px + 2 gaps × 1 px
const MAX_BARS = 3;

export function TopicAccentBars({colors}: {colors: readonly string[]}) {
	// Defensive cap: the caller (topicColorKeysForDoc) already enforces 3,
	// but keep it local so a single-bar caller passing a longer array
	// doesn't accidentally widen the slot.
	const capped = colors.slice(0, MAX_BARS);
	return (
		<span
			aria-hidden
			className="-ml-1 flex shrink-0 items-stretch gap-px self-stretch"
			style={{width: `${SLOT_WIDTH_PX}px`}}
		>
			{capped.map((key, i) => (
				<span
					key={`${i}:${key}`}
					className="w-[3px] rounded-[1px]"
					style={{backgroundColor: topicColorVar(key)}}
				/>
			))}
		</span>
	);
}
