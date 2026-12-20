import { HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_OSASCRIPT_PROGRAM } from "@cairn/contract/config";
import { readKeychainStatus, type ToolRunner } from "./mac-tools.ts";
import { SigningRefusal } from "./refusal.ts";

const PUBLIC_CERTIFICATES_SCRIPT = `ObjC.import('Security');
// Cast CF references before Foundation treats them as objects.
function constant(reference) { return ObjC.castRefToObject(reference); }
function run(arguments) {
  var keychain = Ref();
  var opened = Number($.SecKeychainOpen(arguments[0], keychain));
  if (opened !== 0) return JSON.stringify({error: opened, call: 'SecKeychainOpen'});
  var query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(constant($.kSecClassCertificate), constant($.kSecClass));
  query.setObjectForKey($.NSArray.arrayWithObject(ObjC.castRefToObject(keychain[0])), constant($.kSecMatchSearchList));
  query.setObjectForKey(constant($.kCFBooleanTrue), constant($.kSecReturnRef));
  query.setObjectForKey(constant($.kSecMatchLimitAll), constant($.kSecMatchLimit));
  query.setObjectForKey(constant($.kSecUseAuthenticationUIFail), constant($.kSecUseAuthenticationUI));
  var results = Ref();
  var result = Number($.SecItemCopyMatching(query, results));
  if (result === -25300) return JSON.stringify({names: []});
  if (result !== 0) return JSON.stringify({error: result, call: 'SecItemCopyMatching'});
  var items = ObjC.castRefToObject(results[0]);
  var names = [];
  for (var index = 0; index < Number(items.count); index++) {
    var commonName = Ref();
    var named = Number($.SecCertificateCopyCommonName(items.objectAtIndex(index), commonName));
    if (named !== 0) return JSON.stringify({error: named, call: 'SecCertificateCopyCommonName'});
    if (!commonName[0]) continue;
    names.push(ObjC.unwrap(ObjC.castRefToObject(commonName[0])));
  }
  return JSON.stringify({names: names});
}`;

export async function queryPublicCertificates(run: ToolRunner, keychains: readonly string[], name = HERDR_SIGNING_IDENTITY_NAME): Promise<"empty" | "incomplete"> {
  let found = false;
  for (const keychain of keychains) {
    const status = await readKeychainStatus(run, keychain);
    if (!status.unlocked || !status.readable) throw new SigningRefusal("identity-discovery-incomplete", keychain);
    const result = await run({ program: HERDR_SIGNING_OSASCRIPT_PROGRAM, arguments: ["-l", "JavaScript", "-e", PUBLIC_CERTIFICATES_SCRIPT, keychain] });
    if (result.code !== 0) throw new SigningRefusal("identity-creation-not-admitted", "U3 public-only query unavailable");
    if (parsePublicNames(result.stdout).includes(name)) found = true;
  }
  return found ? "incomplete" : "empty";
}

function parsePublicNames(output: string): string[] {
  let value: unknown;
  try { value = JSON.parse(output); } catch { throw new SigningRefusal("identity-creation-not-admitted", "U3 malformed public-only query"); }
  if (value !== null && typeof value === "object" && Object.keys(value).length === 2 && "error" in value && "call" in value &&
    typeof value.error === "number" && Number.isInteger(value.error) && value.error !== 0 && typeof value.call === "string" &&
    ["SecKeychainOpen", "SecItemCopyMatching", "SecCertificateCopyCommonName"].includes(value.call)) {
    throw new SigningRefusal("identity-creation-not-admitted", `U3 ${value.call} ${value.error}`);
  }
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 1 || !("names" in value) || !Array.isArray(value.names) || !value.names.every((entry: unknown) => typeof entry === "string")) {
    throw new SigningRefusal("identity-creation-not-admitted", "U3 invalid public-only query");
  }
  return value.names;
}
