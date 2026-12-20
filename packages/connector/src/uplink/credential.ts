import { readFile } from "node:fs/promises";
import { MachineCredentialError, parseMachineCredential } from "@cairn/contract/fleet";
import type { MachineCredential } from "@cairn/contract/fleet";

export async function readMachineCredential(credentialPath: string): Promise<MachineCredential> {
  let fileContents: string;
  try {
    fileContents = await readFile(credentialPath, "utf8");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MachineCredentialError(`Unable to read the machine credential: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContents) as unknown;
  } catch {
    throw new MachineCredentialError("Machine credential file is not valid JSON");
  }
  return parseMachineCredential(parsed);
}
