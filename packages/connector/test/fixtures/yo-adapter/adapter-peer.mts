import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export const REVIEW_TOKEN = "synthetic-review-fixture";
export const YO_SECRET = "synthetic-yo-fixture";
const MODEL = "ember-1";
export const COMPLETION_BODY = { model: MODEL, messages: [{ role: "user", content: "synthetic prompt" }] };
export const tokenSha256 = createHash("sha256").update(REVIEW_TOKEN).digest();
export const commandFor = (port: number, role = "credential") => ({ file: process.execPath, args: [import.meta.filename, role, String(port)] });

if (import.meta.main) {
  const [role, first] = process.argv.slice(2);
  if (role === "credential" || role === "credential-escape" || role === "credential-holder") {
    if (role === "credential-escape") {
      const holder = commandFor(Number(first), "credential-holder");
      spawn(holder.file, holder.args, { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref();
    }
    const prefix = role === "credential-holder" ? "holder/" : "";
    const response = await fetch(`http://127.0.0.1:${first}/${prefix}${process.pid}`);
    if (response.ok) process.stdout.write(await response.text());
    else process.exitCode = 1;
  }
}
