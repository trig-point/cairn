import { HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import { parseKeychainList } from "./discovery.ts";
import type { ToolRunner } from "./mac-tools.ts";
import { SigningRefusal } from "./refusal.ts";

export async function readLoginKeychainPath(run: ToolRunner): Promise<string> {
  // macOS 26 rejects domain flags on login-keychain even though its usage lists them.
  const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["login-keychain"] });
  if (result.code !== 0) throw new SigningRefusal("login-keychain-unusable", `login lookup failed (exit code ${result.code})`);
  let paths: string[];
  try { paths = parseKeychainList(result.stdout); }
  catch { throw new SigningRefusal("login-keychain-unusable", "login lookup malformed"); }
  const login = paths[0];
  if (paths.length !== 1 || login === undefined) throw new SigningRefusal("login-keychain-unusable", "login missing/off search list");
  return login;
}
