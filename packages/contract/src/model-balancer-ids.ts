export const MODEL_BALANCER_IDS = ["claude", "codex", "gemini"] as const;
export const DEFAULT_MODEL_BALANCER_IDS = ["claude", "codex"] as const satisfies readonly ModelBalancerId[];
export type ModelBalancerId = (typeof MODEL_BALANCER_IDS)[number];
