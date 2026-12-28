import {CORPUS_READER_MEMORY_META_KEY} from "@cairn/contract";
import type {JSONRPCMessage} from "@modelcontextprotocol/sdk/types.js";

/** Only the process itself can say cheaply, on every system, how much memory it holds. */
export function withReaderMemory(message: JSONRPCMessage, residentBytes: number): JSONRPCMessage {
	if (!("result" in message) || !Array.isArray(message.result.content)) return message;
	return {...message, result: {...message.result, _meta: {...message.result._meta, [CORPUS_READER_MEMORY_META_KEY]: residentBytes}}};
}
