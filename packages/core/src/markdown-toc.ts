
const ATX_HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

export interface HeadingScan {
	/** Heading level, 1–6. */
	depth: number;
	/** Heading text, `#` markers + surrounding whitespace stripped. */
	text: string;
	/** 0-based index of the heading line in `markdown.split("\n")`. */
	line: number;
}


export function scanHeadings(markdown: string): HeadingScan[] {
	const out: HeadingScan[] = [];
	let fenceChar: string | null = null;
	let fenceLen = 0;
	const lines = markdown.split("\n");
	for (let line = 0; line < lines.length; line++) {
		const rawLine = lines[line];
		if (rawLine === undefined) continue; // unreachable (line < lines.length)
		const trimmed = rawLine.trimEnd();
		const bare = trimmed.trimStart();
		const fenceMatch = bare.match(/^(`{3,}|~{3,})/);
		if (fenceMatch) {
			// Group 1 is mandatory when the pattern matches; charAt(0) returns a
			// string (never undefined) for the fence character.
			const fence = fenceMatch[1] ?? "";
			if (fenceChar === null) {
				fenceChar = fence.charAt(0);
				fenceLen = fence.length;
				continue;
			} else {
				const matchChar = fence.charAt(0);
				const matchLen = fence.length;
				const isBareFence = bare.slice(matchLen).trim() === "";
				if (matchChar === fenceChar && matchLen >= fenceLen && isBareFence) {
					fenceChar = null;
					fenceLen = 0;
				}
				continue;
			}
		}
		if (fenceChar !== null) continue;
		const match = ATX_HEADING.exec(trimmed);
		if (!match) continue;
		const text = (match[2] ?? "").trim();
		if (text === "") continue;
		out.push({depth: (match[1] ?? "").length, text, line});
	}
	return out;
}
