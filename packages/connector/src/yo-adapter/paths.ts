import { join } from "node:path";
import { accountConfigFolder, accountStateFolder } from "@cairn/contract/config";

export const adapterConfigPath = (home: string) => join(accountConfigFolder(home), "review/adapter.json");
export const alertStatePath = (home: string) => join(accountStateFolder(home), "review-adapter-yo-login.json");
export const yoProgramPath = (home: string) => join(home, ".local/bin/yo");
