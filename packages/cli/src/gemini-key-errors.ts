/** A failure whose line stands alone: repeating the command would not help. */
export class GeminiNoRetry extends Error {}

export const geminiKeyNotFound = () => new GeminiNoRetry("Gemini key fingerprint was not found. List keys: cairn model-gateway usage gemini");
