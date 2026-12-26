/*
 * Preload for test processes only: makes a flush to disk return at once. No test here can observe
 * a flush, and on a slow runner the flushes take a large share of the suite's time (CAI-7135).
 */
import fs from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const handle = await open(import.meta.filename, "r");
const fileHandle = Object.getPrototypeOf(handle) as { sync: () => Promise<void>; datasync: () => Promise<void> };
await handle.close();
fileHandle.sync = fileHandle.datasync = () => Promise.resolve();
fs.fsyncSync = fs.fdatasyncSync = () => undefined;
fs.fsync = fs.fdatasync = ((_descriptor: number, done: (error: null) => void) => { process.nextTick(done, null); }) as typeof fs.fsync;
syncBuiltinESMExports();
