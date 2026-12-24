import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { checkCodexGateway } from "../src/model-gateway/codex-gateway-check.ts";
import { codexProviderSettings, editCodexDefault, repairCodexDefault, writeCodexDefault } from "../src/model-gateway/codex-default.ts";

const value = { port: 4545, node: "/opt/node/bin/node", entry: "/srv/o'neil/release/bin.js" };
const posix = { skip: process.platform === "win32" };

function text(source: string, next: typeof value | "remove" = value): string {
  const edit = editCodexDefault(source, next === "remove" ? undefined : next);
  assert.ok("text" in edit, "skipped" in edit ? edit.skipped : "");
  return edit.text;
}

async function scratch(run: (path: string, folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "codex-default-"));
  try { await run(join(folder, "config.toml"), folder); }
  finally { await rm(folder, { recursive: true, force: true }); }
}

void test("the block sits above the first table and leaves every other byte", () => {
  for (const source of ["", "\uFEFFmodel = 'a'\n", "model = 'a'\r\n[t]\r\nk = 1\r\n", "model = 'a'", "[projects.\"/x\"]\ntrust_level = 'trusted'\n",
    "notes = \"\"\"\n[heading]\nmodel_provider = 'x'\n\"\"\"\n", "[model_providers.other]\nname = 'other'\n"]) {
    const written = text(source);
    assert.ok(written.replace("\uFEFF", "").startsWith("# >>> cairn model gateway >>>"), source);
    const parsed = parse(written.replace("\uFEFF", "")) as { model_provider?: string;
      model_providers?: Record<string, { base_url?: string; auth?: { command?: string; args?: string[] } }> };
    assert.equal(parsed.model_provider, "cairn-gateway");
    assert.equal(parsed.model_providers?.["cairn-gateway"]?.base_url, "http://127.0.0.1:4545/backend-api/codex");
    assert.deepEqual({ ...parsed.model_providers?.["cairn-gateway"]?.auth },
      { command: value.node, args: [value.entry, "codex-gateway-check", "4545"] });
    assert.equal(text(written, "remove"), source, "removal restores the file");
    assert.equal(text(written), written, "a second pass changes nothing");
  }
});

void test("a key Codex saved inside the block survives a rerun and a removal", () => {
  const saved = text("[t]\nk = 1\n").replace("# <<<", "model = \"gpt\"\n# <<<");
  assert.match(text(saved, { ...value, port: 9 }), /127\.0\.0\.1:9\/[^]*model = "gpt"\n# <<</u);
  assert.equal(text(saved, "remove"), "model = \"gpt\"\n[t]\nk = 1\n");
});

void test("a config that chooses its own provider or profile is left alone and named", () => {
  for (const [source, reason] of [
    ["model_provider = 'codex-lb'\n", "it already sets model_provider"],
    ["profile = 'work'\n", "it already sets profile"],
    ["[model_providers.cairn-gateway]\nname = 'mine'\n", "it already sets cairn-gateway"],
    ["[model_providers]\n", "it cannot hold the block"],
    ["not toml =\n", "it is not valid TOML"],
    ["# >>> cairn model gateway >>>\n", "its Cairn markers are unpaired"],
    [text("").replace("model_provider='cairn-gateway'", "model_provider = \"openai\""), "it already sets model_provider"],
  ] as const) assert.deepEqual(editCodexDefault(source, value), { skipped: reason }, source);
});

void test("writing keeps the file's mode, creates a private one and refuses a link", posix, async () => scratch(async (path, folder) => {
  assert.equal(await writeCodexDefault(path, value), "written");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await rm(path);
  await writeFile(path, "model = 'a'\n", { mode: 0o640 });
  assert.equal(await writeCodexDefault(path, value), "written");
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  assert.equal(await writeCodexDefault(path, value), "unchanged");
  assert.deepEqual(await readdir(folder), ["config.toml"]);
  const link = join(folder, "linked.toml");
  await symlink(path, link);
  assert.deepEqual(await writeCodexDefault(link, value), { skipped: "it is not a regular file" });
}));

void test("a port repair moves only an existing block", async () => scratch(async (path) => {
  assert.equal(await repairCodexDefault(path, { ...value, port: 7 }), "unchanged");
  await writeFile(path, "model = 'a'\n");
  assert.equal(await repairCodexDefault(path, { ...value, port: 7 }), "unchanged");
  await writeCodexDefault(path, value);
  assert.equal(await repairCodexDefault(path, { ...value, port: 7 }), "written");
  assert.equal(await readFile(path, "utf8"), text("model = 'a'\n", { ...value, port: 7 }));
}));

void test("the flags and the block carry the same provider values", () => {
  const written = text("");
  for (const [key, setting] of codexProviderSettings(value.port)) assert.ok(written.includes(`\n${key}=${setting}\n`), key);
});

void test("the check prints only for a gateway that answers, and names it otherwise", async () => {
  let status = 200;
  const asked: string[] = [];
  const server = createServer((request, response) => { asked.push(request.url ?? ""); response.writeHead(status).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = String((server.address() as { port: number }).port);
  const run = async () => {
    let printed = "";
    let failed = "";
    const code = await checkCodexGateway(port, { print: (line) => { printed += line; }, fail: (line) => { failed += line; } },
      new AbortController().signal);
    return { code, printed, failed };
  };
  try {
    assert.deepEqual(await run(), { code: 0, printed: "cairn-gateway\n", failed: "" });
    assert.deepEqual(asked, ["/backend-api/codex/models?client_version=0.0.0"]);
    status = 502;
    assert.deepEqual(await run(), { code: 1, printed: "", failed: `Cairn gateway down on 127.0.0.1:${port} (HTTP 502).\n` });
  } finally {
    server.close();
    await once(server, "close");
  }
  assert.deepEqual(await run(), { code: 1, printed: "", failed: `Cairn gateway down on 127.0.0.1:${port} (ECONNREFUSED).\n` });
});
