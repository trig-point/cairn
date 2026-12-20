import { dirname, join } from "node:path";
import { CONFIG_DIRECTORY_NAME, resolveConfigFilePath, resolveHerdrSigningStateDirectory, STATE_HOME_FALLBACK_SEGMENTS } from "@cairn/contract/config";
import { SigningRefusal } from "./refusal.ts";

export interface TesterAccount {
  readonly uid: number;
  readonly euid: number | undefined;
  readonly homedir: string;
  readonly platform: string;
}

interface TesterFlags { readonly "disposable-mac"?: boolean }
export type TesterFilesystemProbe = (path: string) => Promise<unknown>;

export async function assertTesterAccount(account: TesterAccount, flags: TesterFlags, probe: TesterFilesystemProbe): Promise<void> {
  if (account.platform !== "darwin" || account.uid <= 0 || account.euid !== account.uid) {
    throw new SigningRefusal("signing-account-unusable", "probe requires a non-root macOS account running as its owner");
  }
  if (flags["disposable-mac"] !== true) {
    throw new SigningRefusal("disposable-mac-required", "Pass --disposable-mac only on a Mac whose keychain will be discarded. This kit imports three narrowly named keys into this account's login keychain and leaves them there.");
  }
  const paths = [
    dirname(resolveConfigFilePath({ HOME: account.homedir })),
    join(account.homedir, ...STATE_HOME_FALLBACK_SEGMENTS, CONFIG_DIRECTORY_NAME),
    resolveHerdrSigningStateDirectory(account.homedir),
  ];
  for (const path of paths) {
    try { await probe(path); }
    catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw new SigningRefusal("tester-state-unreadable", path);
    }
    throw new SigningRefusal("tester-state-present", path);
  }
}
