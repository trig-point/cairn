import assert from "node:assert/strict";
import test from "node:test";
import { PERSON_CHECK_REFUSED, PROVIDER_KEYS_REASON_TEXT } from "@cairn/contract";
import type { providerKeyNotice } from "../src/features/settings/providers/GeminiKeys.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

void test("provider key refusal reports when the device key was saved first", async () => {
  const [module] = await loadWebSsrModules(["/src/features/settings/providers/GeminiKeys.tsx"]);
  const notice = (module as { providerKeyNotice: typeof providerKeyNotice }).providerKeyNotice;
  const request = { op: "add", balancer: "gemini", key: "test-value" } as const;
  const reply = { status: "unavailable", reason: PERSON_CHECK_REFUSED } as const;
  assert.equal(notice(request, reply, PROVIDER_KEYS_REASON_TEXT, true), "Device key saved. Provider key save cancelled.");
  assert.equal(notice(request, reply, PROVIDER_KEYS_REASON_TEXT), PROVIDER_KEYS_REASON_TEXT[PERSON_CHECK_REFUSED]);
  assert.equal(notice(request, { ...reply, message: "Host refusal" }, PROVIDER_KEYS_REASON_TEXT, true), "Host refusal");
});
