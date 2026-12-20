import {ChevronDown, ChevronUp, X} from "lucide-react";
import type {DocFind} from "./use-doc-find.ts";

/*
 * C18.4v find bar. Floats top-right inside the reader, deliberately
 * OUTSIDE the scroll container so its own text is never a search hit.
 */
export function DocFindBar({find}: {find: DocFind}) {
	if (!find.open) return null;

	const noHits = find.query !== "" && find.count === 0;

	return (
		<div className="absolute right-3 top-2 z-10 flex items-center gap-1.5 rounded-md border bg-surface-overlay px-2 py-1.5 shadow-md">
			<input
				ref={find.inputRef}
				value={find.query}
				onChange={(e) => find.setQuery(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						e.preventDefault();
						if (e.shiftKey) find.prev();
						else find.next();
					} else if (e.key === "Escape") {
						e.preventDefault();
						find.close();
					}
				}}
				placeholder="Find in document"
				aria-label="Find in document"
				className="w-44 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
			/>
			<span
				className={`min-w-14 text-right font-mono text-[11px] tabular-nums ${
					noHits ? "text-destructive" : "text-muted-foreground"
				}`}
			>
				{find.query === ""
					? ""
					: noHits
						? "No results"
						: `${find.position}/${find.count}`}
			</span>
			<div className="flex items-center">
				<button
					type="button"
					onClick={find.prev}
					disabled={find.count === 0}
					title="Previous match (Shift+Enter)"
					aria-label="Previous match"
					className="rounded p-0.5 text-muted-foreground hover:bg-accent/10 hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
				>
					<ChevronUp className="size-3.5" />
				</button>
				<button
					type="button"
					onClick={find.next}
					disabled={find.count === 0}
					title="Next match (Enter)"
					aria-label="Next match"
					className="rounded p-0.5 text-muted-foreground hover:bg-accent/10 hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
				>
					<ChevronDown className="size-3.5" />
				</button>
				<button
					type="button"
					onClick={find.close}
					title="Close (Esc)"
					aria-label="Close find"
					className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent/10 hover:text-foreground"
				>
					<X className="size-3.5" />
				</button>
			</div>
		</div>
	);
}
