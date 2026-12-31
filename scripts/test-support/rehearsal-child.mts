import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

export const rehearsalStarted = "started";

export function rehearsalFixture(mode: "crash" | "stamp" | "hang", value: string): void {
  if (mode === "crash") process.exit(4);
  const server = createServer((_request, response) => response.end(value));
  server.listen(0, "127.0.0.1", () => {
    if (mode === "hang") {
      const temporaryMarker = `${value}.tmp`;
      writeFileSync(temporaryMarker, rehearsalStarted);
      renameSync(temporaryMarker, value);
      return;
    }
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Fixture has no port");
    console.log("rehearsal listening", address.port);
  });
}
