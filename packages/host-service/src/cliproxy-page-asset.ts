import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

/** management.html v1.29.9 of router-for-me/Cli-Proxy-API-Management-Center (MIT, licence beside it). The hash is of the unpacked page. */
export const GEMINI_PAGE_SHA256 = "63930daf9177d0796772922d5192db6db75cada7b6415b529a4a21c0fb5e675a";
export const GEMINI_PAGE_DAMAGED = "The Gemini page in this release is damaged.";

export async function readGeminiPage(url = new URL("./cliproxy-page/management.html.gz", import.meta.url)): Promise<Buffer> {
  const page = await readFile(url).then(packed => gunzipSync(packed)).catch((cause: unknown) => { throw new Error(GEMINI_PAGE_DAMAGED, { cause }); });
  if (createHash("sha256").update(page).digest("hex") !== GEMINI_PAGE_SHA256) throw new Error(GEMINI_PAGE_DAMAGED);
  return page;
}
