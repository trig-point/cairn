import { dirname } from "node:path";
import { createWindowsConfigWriteOperations, withSharedPowerShell } from "@cairn/host-service";

export function withWindowsFixturePowerShell<Value>(work: () => Promise<Value>): Promise<Value> {
  return withSharedPowerShell(work);
}

export async function writeWindowsPrivateFixture(file: string, text: string): Promise<void> {
  const writer = createWindowsConfigWriteOperations();
  await writer.createPrivateDirectory(dirname(file));
  await writer.writeNewFile(file, text);
}
