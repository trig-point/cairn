import { unlinkSync } from "node:fs";
import { createServer } from "node:net";

const socketPath = process.argv[2];
if (socketPath === undefined || socketPath.length === 0) throw new Error("Control socket required");
const listener = createServer(connection => {
  connection.once("data", () => {
    unlinkSync(socketPath);
    connection.end('{"ok":true,"message":"pong"}\n');
    listener.close(() => process.exit(0));
  });
});
process.stdin.once("data", () => {
  unlinkSync(socketPath);
  listener.close(() => process.exit(0));
});
listener.listen(socketPath, () => console.log("retiring daemon ready"));
