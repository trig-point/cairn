// A checkout written object by object, so a test needs no Git process.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

function unpackedGitObject(directory: string, type: string, data: string | Buffer): string {
  const object = Buffer.concat([Buffer.from(`${type} ${Buffer.byteLength(data)}\0`), Buffer.from(data)]);
  const id = createHash("sha1").update(object).digest("hex");
  const bucket = join(directory, ".git", "objects", id.slice(0, 2));
  mkdirSync(bucket, { recursive: true });
  writeFileSync(join(bucket, id.slice(2)), deflateSync(object));
  return id;
}
function unpackedGitTree(directory: string, files: readonly (readonly [string, string | Buffer, string])[]): string {
  const folders = new Map<string, [string, string | Buffer, string][]>();
  const rows: [string, string, string][] = [];
  for (const [name, content, mode] of files) {
    const [folder, ...rest] = name.split("/");
    if (rest.length) folders.set(folder!, [...folders.get(folder!) ?? [], [rest.join("/"), content, mode]]);
    else rows.push([mode, name, unpackedGitObject(directory, "blob", content)]);
  }
  for (const [name, inner] of folders) rows.push(["40000", name, unpackedGitTree(directory, inner)]);
  return unpackedGitObject(directory, "tree", Buffer.concat(rows.map(([mode, name, id]) =>
    Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]))));
}
export function checkout(directory: string, files: readonly (readonly [string, string | Buffer, string])[] = [], parent?: string): string {
  const tree = unpackedGitTree(directory, files);
  const content = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author Seat <seat@example.invalid> 1 +0000\ncommitter Seat <seat@example.invalid> 1 +0000\n\nSeat fixture\n`;
  const head = unpackedGitObject(directory, "commit", content);
  mkdirSync(join(directory, ".git", "refs"), { recursive: true });
  writeFileSync(join(directory, ".git", "HEAD"), head + "\n");
  return head;
}
