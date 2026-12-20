const corpusPortalRootAttribute = "data-corpus-portal-root";

/**
 * The element every portaled corpus component mounts into. The corpus theme tokens
 * are scoped to `.corpus-desktop`, and a portal under document.body sits outside that
 * scope, so this container carries the class itself (CAI-2136). Returns undefined
 * where there is no document, which leaves the portal on its own default.
 */
export function corpusPortalContainer(): HTMLElement | undefined {
	if (typeof document === "undefined") return undefined;
	const existing = document.body.querySelector<HTMLElement>(`:scope > [${corpusPortalRootAttribute}]`);
	if (existing !== null) return existing;
	const container = document.createElement("div");
	container.setAttribute(corpusPortalRootAttribute, "");
	container.className = "corpus-desktop";
	document.body.append(container);
	return container;
}
