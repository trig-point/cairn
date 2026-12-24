import { join } from "node:path";

export const adapterConfigPath = (home: string) => join(home, ".config/cairn/review/adapter.json");
export const alertStatePath = (home: string) => join(home, ".local/state/cairn/review-adapter-yo-login.json");
export const yoProgramPath = (home: string) => join(home, ".local/bin/yo");
