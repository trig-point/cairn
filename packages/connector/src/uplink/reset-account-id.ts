import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileDurablyExclusive } from "../durable-write.ts";

export function resetAccountIdReader(path: string | undefined, onDiagnostic: (message: string) => void) {
  let key: Buffer | undefined;
  return (identity: string): string | undefined => {
    if (path === undefined) return undefined;
    try {
      if (key === undefined) {
        try {
          key = readFileSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          const created = writeFileDurablyExclusive(path, randomBytes(32), 0o600);
          if (!created.written) onDiagnostic("Reset account identity key could not be created exclusively");
          key = readFileSync(path);
        }
        if (key.length !== 32) {
          key = undefined;
          throw new Error("Invalid account identity key length");
        }
      }
      return createHmac("sha256", key).update(identity).digest("hex");
    } catch (error) {
      onDiagnostic(`Reset account identity unavailable (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    }
  };
}
