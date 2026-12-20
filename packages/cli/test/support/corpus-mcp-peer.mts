import { copyFile, writeFile } from "node:fs/promises";

export type PeerExtras = Readonly<{ indexStatus?: string; indexStatusError?: boolean; cwdFile?: string }>;

export interface CorpusMcpPeerOptions extends PeerExtras {
  readonly replay?: Readonly<{ repliesPath: string; calls: string }>;
  readonly publication?: Readonly<{ root: string; calls: string; writeModule: string; hitPath: string; notFoundPath: string }>;
}

export async function installCorpusMcpPeer(serverPath: string, serverName: string, tools: readonly object[] = [], options: CorpusMcpPeerOptions = {}): Promise<void> {
  await writeFile(`${serverPath}.json`, JSON.stringify({ serverName, tools, ...options }));
  await copyFile(new URL("./corpus-mcp-peer.mjs", import.meta.url), serverPath);
}
