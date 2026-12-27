import assert from "node:assert/strict";
import test from "node:test";
import { runsAsSystemService } from "../src/system-service.ts";

void test("CAI-7312: only a Mac process whose own label has a system service file runs as a system service", () => {
  const daemon = (path: string) => path === "/Library/LaunchDaemons/cairn.connector.plist";
  assert.equal(runsAsSystemService("darwin", { XPC_SERVICE_NAME: "cairn.connector" }, daemon), true);
  assert.equal(runsAsSystemService("darwin", { XPC_SERVICE_NAME: "other.agent" }, daemon), false, "a LaunchAgent");
  assert.equal(runsAsSystemService("darwin", {}, () => true), false, "not started by launchd");
  assert.equal(runsAsSystemService("win32", { XPC_SERVICE_NAME: "cairn.connector" }, daemon), false);
});
