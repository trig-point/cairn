/*
 * A long-lived MCP server loads the Cairn config on every read and write call, so a warning about the
 * file would repeat on each one. The read root and the write route share this, and a server emits each
 * warning once over its lifetime.
 */
import {writeConfigWarningToStderr} from "@cairn/contract/config";

const deliveredWarnings = new Set<string>();

export function warnOncePerProcess(message: string): void {
	if (deliveredWarnings.has(message)) return;
	deliveredWarnings.add(message);
	writeConfigWarningToStderr(message);
}
