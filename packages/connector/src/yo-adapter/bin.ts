#!/usr/bin/env node
import { homedir } from "node:os";

import { createReviewAdapter } from "./adapter.ts";
import { readAdapterConfig } from "./adapter-config.ts";
import { serviceLoginAlert } from "./login-alert.ts";
import { adapterConfigPath } from "./paths.ts";
import { serve } from "./service.ts";

await serve(() => {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || uid === undefined) throw new Error("invalid service identity");
  return createReviewAdapter(readAdapterConfig(adapterConfigPath(homedir()), uid), { loginAlert: serviceLoginAlert() });
});
