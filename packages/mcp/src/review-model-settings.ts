import {reviewModelSettingsAnswerSchema, reviewModelSettingsSaveSchema, reviewModelSettingsUndoSchema,
	type ReviewModelSettingsAnswer, type ServerMessage} from "@cairn/contract";
import {z} from "zod";

// The host validates documents so callers receive the same field issues and voting floors as the web route.
export const reviewModelSettingsToolInput = z.looseObject({
	revision: reviewModelSettingsSaveSchema.shape.revision,
	document: z.json().optional(),
	undo: reviewModelSettingsUndoSchema.shape.undo.optional(),
});

export function reviewModelSettingsToolResult(answer: ReviewModelSettingsAnswer) {
	return {
		content: [{type: "text" as const, text: JSON.stringify(answer)}],
		structuredContent: answer,
		isError: answer.status === "refused" || answer.status === "unreadable",
	};
}

export function reviewModelSettingsWriteResult(reply: ServerMessage) {
	if (reply.type === "review-model-settings.result") {
		try {
			return reviewModelSettingsToolResult(reviewModelSettingsAnswerSchema.parse(JSON.parse(reply.answer)));
		} catch (error) {
			console.error("[cairn-mcp] review model settings reply:", error instanceof Error ? error.name : typeof error);
		}
	}
	return reviewModelSettingsToolResult({
		status: "refused", code: "unconfirmed", error: "Could not confirm the review model settings change",
	});
}
