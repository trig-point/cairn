import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

export function rehearsalFixture(mode: "crash" | "stamp" | "hang", value: string): void {
  if (mode === "crash") process.exit(4);
  const server = createServer((_request, response) => response.end(value));
  server.listen(0, "127.0.0.1", () => {
    if (mode === "hang") { writeFileSync(value, "started"); return; }
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Fixture has no port");
    console.log("rehearsal listening", address.port);
  });
}
