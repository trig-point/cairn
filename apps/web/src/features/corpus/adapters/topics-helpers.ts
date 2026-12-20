import type { ParsedTopic } from "../core/index.ts";
function topicContainsDoc(topic: Pick<ParsedTopic, "docs">, docPath: string): boolean {
	return topic.docs.includes(docPath);
}
function topicContainsTicket(topic: Pick<ParsedTopic, "tickets">, ticketKey: string): boolean {
	return topic.tickets.some((item) => item.toUpperCase() === ticketKey.toUpperCase());
}
export function topicsForDoc<TTopic extends Pick<ParsedTopic, "docs">>(
	topics: readonly TTopic[],
	docPath: string,
): TTopic[] {
	return topics.filter((topic) => topicContainsDoc(topic, docPath));
}
function topicsForTicket<TTopic extends Pick<ParsedTopic, "tickets">>(
	topics: readonly TTopic[],
	ticketKey: string,
): TTopic[] {
	return topics.filter((topic) => topicContainsTicket(topic, ticketKey));
}
function sortTopicsByOrder<TTopic extends Pick<ParsedTopic, "slug" | "order">>(
	topics: readonly TTopic[],
): TTopic[] {
	return [...topics].sort(
		(firstTopic, secondTopic) =>
			(firstTopic.order ?? Infinity) - (secondTopic.order ?? Infinity) ||
			firstTopic.slug.localeCompare(secondTopic.slug),
	);
}
export function topicColorKeyForTicket<TTopic extends Pick<ParsedTopic, "tickets" | "color" | "slug" | "order">>(
	topics: readonly TTopic[],
	ticketKey: string,
): string | null {
	return sortTopicsByOrder(topicsForTicket(topics, ticketKey)).find((topic) => topic.color)?.color ?? null;
}
export function topicColorKeysForDoc<TTopic extends Pick<ParsedTopic, "docs" | "color" | "slug" | "order">>(
	topics: readonly TTopic[],
	docPath: string,
	cap = 3,
): string[] {
	return sortTopicsByOrder(topicsForDoc(topics, docPath))
		.flatMap((topic) => (topic.color ? [topic.color] : []))
		.slice(0, cap);
}
