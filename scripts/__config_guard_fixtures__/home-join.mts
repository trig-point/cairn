import * as os from "node:os";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
join(os.homedir(), ".claude", "bin")
resolve(homedir(), ".codex/bin")
join(homedir(), "Developer", "project")
