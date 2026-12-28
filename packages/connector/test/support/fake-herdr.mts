import { readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";

const frames = JSON.parse(await readFile(new URL("../fixtures/agent-forget-daemon-frames.json", import.meta.url), "utf8")) as Readonly<{
  ping: Readonly<{ reply: Readonly<{ result: unknown }> }>;
  forgetSessionless: Readonly<{ listBefore: Readonly<{ reply: Readonly<{ result: Readonly<{ agents: readonly Readonly<Record<string, unknown>>[] }> }> }> }>;
}>;

/** A Muse row as Herdr lists one: a captured agent row, and never a session. */
export function museRow(): Readonly<Record<string, unknown>> & Readonly<{ pane_id: string; terminal_id: string }> {
  const { agent_session, ...row } = frames.forgetSessionless.listBefore.reply.result.agents[0]!;
  void agent_session;
  return { ...row, agent: "muse" } as never;
}

/** A Herdr on a real socket that answers the reads the feed and the client start with. */
export async function fakeHerdr(socketPath: string): Promise<Readonly<{ close(): Promise<void> }>> {
  const results = new Map<string, unknown>([
    ["ping", frames.ping.reply.result],
    ["agent.list", { type: "agent_list", agents: [museRow()] }],
    ["pane.list", { type: "pane_list", panes: [] }],
  ]);
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("close", () => open.delete(socket));
    let text = "";
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (!text.includes("\n")) return;
      const { id, method } = JSON.parse(text.slice(0, text.indexOf("\n"))) as { id: string; method: string };
      // An event stream stays open and says nothing.
      if (results.has(method)) socket.end(`${JSON.stringify({ id, result: results.get(method) })}\n`);
    });
  });
  await rm(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => { resolve(); }); });
  return { close: async () => {
    for (const socket of open) socket.destroy();
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    await rm(socketPath, { force: true });
  } };
}
