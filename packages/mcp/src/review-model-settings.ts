import {reviewModelSettingsAnswerSchema, type ReviewModelSettingsAnswer, type ServerMessage} from "@cairn/contract";

export function reviewModelSettingsToolResult(answer: ReviewModelSettingsAnswer) {
	return {
		content: [{type: "text" as const, text: JSON.stringify(answer)}],
		structuredContent: answer,
		isError: answer.status === "refused" || answer.status === "unreadable",
	};
}

export const reviewModelSettingsUnconfirmed = () => reviewModelSettingsToolResult({
	status: "refused", code: "unconfirmed", error: "Could not confirm the review model settings change",
});

export function reviewModelSettingsWriteResult(reply: ServerMessage) {
	if (reply.type === "error") {
		console.error("[cairn-mcp] review model settings host error:", reply.code);
		if (reply.code === "unknown-message-type") {
			return reviewModelSettingsToolResult({
				status: "refused", code: "denied", error: "Nothing changed. Update Cairn on the host.",
			});
		}
	}
	if (reply.type === "review-model-settings.result") {
		try {
			return reviewModelSettingsToolResult(reviewModelSettingsAnswerSchema.parse(JSON.parse(reply.answer)));
		} catch (error) {
			console.error("[cairn-mcp] review model settings reply:", error instanceof Error ? error.name : typeof error);
		}
	}
	return reviewModelSettingsUnconfirmed();
}
