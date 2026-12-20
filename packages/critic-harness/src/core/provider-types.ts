import type { ProviderUsage } from "./usage.ts";

interface ToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments: string };
  extra_content?: unknown;
}

export interface ChatMessage {
  role: string;
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ProviderChoice {
  finish_reason?: string;
  message?: ChatMessage;
}

export interface ProviderResponse {
  choices?: ProviderChoice[];
  error?: unknown;
  model?: string;
  provider?: string;
  usage?: ProviderUsage;
}
