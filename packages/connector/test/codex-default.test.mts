import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { GROK_MODELS } from "@cairn/contract";
import { checkCodexGateway } from "../src/model-gateway/codex-gateway-check.ts";
import { codexDefaultsToCairn, codexGrokRouteFlags, codexPaidProviderSettings, codexProviderSettings, editCodexDefault, repairCodexDefault, writeCodexDefault } from "../src/model-gateway/codex-default.ts";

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
    assert.equal(parsed.model_provider, "cairn-gateway-default");
    assert.equal(parsed.model_providers?.["cairn-gateway-default"]?.base_url, "http://127.0.0.1:4545/backend-api/codex");
    assert.deepEqual({ ...parsed.model_providers?.["cairn-gateway-default"]?.auth },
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

void test("a person's line inside the marks stays through a repair and a removal, whatever it mentions", async () => scratch(async (path) => {
  const theirs = "model_provider = \"openai\" # not cairn-gateway-default\n";
  await writeFile(path, text("").replace("model_provider='cairn-gateway-default'\n", theirs));
  assert.equal(await repairCodexDefault(path, { ...value, port: 9 }), "written");
  const moved = await readFile(path, "utf8");
  assert.match(moved, /127\.0\.0\.1:9\//u);
  assert.ok(!moved.includes("model_provider='"), moved);
  assert.equal(text(moved, "remove"), theirs);
  const under = "[profiles.work]\nmodel_provider = 'cairn-gateway-default'\n";
  assert.equal(text(text("").replace("# <<<", `${under}# <<<`), "remove"), under);
}));

void test("an existing block follows the port under a person's profile or base URL", async () => scratch(async (path) => {
  for (const theirs of ["profile = 'work'\n", "openai_base_url = '/mine/v1'\n"]) {
    await writeFile(path, `${text("")}${theirs}`);
    assert.equal(await repairCodexDefault(path, { ...value, port: 9 }), "written", theirs);
    assert.equal(await readFile(path, "utf8"), `${text("", { ...value, port: 9 })}${theirs}`);
  }
}));

void test("a block someone commented out stays out", async () => scratch(async (path) => {
  const commented = text("").split(/(?<=\n)/u).map((line) => `# ${line}`).join("");
  await writeFile(path, commented);
  assert.equal(await repairCodexDefault(path, { ...value, port: 9 }), "unchanged");
  assert.equal(await readFile(path, "utf8"), commented);
}));

void test("a lone begin mark over Cairn's lines is still the block", async () => scratch(async (path) => {
  // What Codex leaves after removing the table under the block: no end mark, the next table kept.
  for (const rest of ["", "\n[mcp_servers.other]\ncommand = \"x\"\n"]) {
    const lone = text("").replace("# <<< cairn model gateway <<<\n", "") + rest;
    assert.equal(text(lone, "remove"), rest);
    assert.equal(text(lone), text("") + rest);
    await writeFile(path, lone);
    assert.equal(await repairCodexDefault(path, { ...value, port: 9 }), "written");
  }
  assert.deepEqual(editCodexDefault("# >>> cairn model gateway >>>\nmodel = 'mine'\n", value), { skipped: "its Cairn markers are unpaired" });
}));

void test("a failed write leaves the file as before, or names the copy", async () => scratch(async (path, folder) => {
  await writeFile(path, "model = 'a'\n");
  const failing = (times: number) => ({ rm, writeFile: (async (...args: Parameters<typeof writeFile>) => {
    if (args[0] !== path || times-- <= 0) return await writeFile(...args);
    await writeFile(path, "");
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  }) as typeof writeFile });
  assert.deepEqual(await writeCodexDefault(path, value, "win32", failing(1)), { failed: "it could not be written (ENOSPC)" });
  assert.equal(await readFile(path, "utf8"), "model = 'a'\n");
  assert.deepEqual(await readdir(folder), ["config.toml"]);
  const failed = await writeCodexDefault(path, value, "win32", failing(2));
  const copy = (await readdir(folder)).find((name) => name !== "config.toml")!;
  assert.deepEqual(failed, { failed: `it could not be written (ENOSPC); a copy is at ${join(folder, copy)}` });
  assert.equal(await readFile(join(folder, copy), "utf8"), "model = 'a'\n");
}));

void test("an in-place write that cannot open the file, or cannot delete its copy, ends clean", posix, async () => scratch(async (path, folder) => {
  await writeFile(path, "model = 'a'\n");
  const kept = { writeFile, rm: () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) };
  assert.equal(await writeCodexDefault(path, value, "win32", kept), "written");
  for (const name of await readdir(folder)) if (name !== "config.toml") await rm(join(folder, name));
  const written = await readFile(path, "utf8");
  await chmod(path, 0o400);
  assert.deepEqual(await writeCodexDefault(path, undefined, "win32"), { failed: "it could not be written (EACCES)" });
  assert.equal(await readFile(path, "utf8"), written);
  assert.deepEqual(await readdir(folder), ["config.toml"]);
}));

void test("a config defaults to Cairn's block only while its own choice does not win", async () => scratch(async (path) => {
  assert.equal(await codexDefaultsToCairn(path), false);
  for (const [source, expected] of [
    ["model_provider = 'codex-lb'\n", false],
    ["model = 'a'\n", false],
    [text(""), true],
    [`${text("")}profile = 'work'\n[profiles.work]\nmodel_provider = 'openai'\n`, false],
  ] as const) {
    await writeFile(path, source);
    assert.equal(await codexDefaultsToCairn(path), expected, source);
  }
}));

void test("a config that chooses its own provider or profile is left alone and named", () => {
  for (const [source, reason] of [
    ["model_provider = 'codex-lb'\n", "it already sets model_provider"],
    ["profile = 'work'\n", "it already sets profile"],
    ["[model_providers.cairn-gateway-default]\nname = 'mine'\n", "it already sets cairn-gateway-default"],
    ["model_provider = \"openai\"\n", "it already sets model_provider"],
    ["openai_base_url = '/mine/v1'\n", "it already sets openai_base_url"],
    ["[model_providers]\n", "it cannot hold the block"],
    ["not toml =\n", "it is not valid TOML"],
    ["# >>> cairn model gateway >>>\n", "its Cairn markers are unpaired"],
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

void test("the block carries the lane flags' provider values under an id of its own", () => {
  const written = text("");
  for (const [key, setting] of codexProviderSettings(value.port)) {
    const own = [key, setting].map((part) => part.replace(/cairn-gateway/u, "cairn-gateway-default"));
    assert.ok(written.includes(`\n${own.join("=")}\n`), key);
    if (key !== "model_provider") assert.ok(!written.includes(`${key}=`), `shared key ${key}`);
  }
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
  // The check may reuse the connection it kept from the last answer, which reads as a reset rather than a refusal.
  const { failed, ...gone } = await run();
  assert.deepEqual(gone, { code: 1, printed: "" });
  assert.match(failed, new RegExp(`^Cairn gateway down on 127\\.0\\.0\\.1:${port} \\((ECONNREFUSED|ECONNRESET)\\)\\.\\n$`, "u"));
});

void test("Grok provider settings add retry and idle limits while other paid keys stay unchanged", () => {
  const work = codexPaidProviderSettings(4545, "work");
  assert.deepEqual(work, [
    ["model_providers.cairn-gateway-paid.name", "'openai'"],
    ["model_providers.cairn-gateway-paid.base_url", "'http://127.0.0.1:4545/paid/work/v1'"],
    ["model_providers.cairn-gateway-paid.wire_api", "'responses'"],
    ["model_providers.cairn-gateway-paid.supports_websockets", "false"],
    ["model_provider", "'cairn-gateway-paid'"],
  ]);
  assert.deepEqual(codexPaidProviderSettings(4545, "grok"), [
    ["model_providers.cairn-gateway-paid.name", "'openai'"],
    ["model_providers.cairn-gateway-paid.base_url", "'http://127.0.0.1:4545/paid/grok/v1'"],
    ["model_providers.cairn-gateway-paid.wire_api", "'responses'"],
    ["model_providers.cairn-gateway-paid.supports_websockets", "false"],
    ["model_provider", "'cairn-gateway-paid'"],
    ["model_providers.cairn-gateway-paid.stream_max_retries", "0"],
    ["model_providers.cairn-gateway-paid.request_max_retries", "0"],
    ["model_providers.cairn-gateway-paid.stream_idle_timeout_ms", "900000"],
  ]);
  assert.deepEqual(codexGrokRouteFlags(GROK_MODELS["grok-4.7"]), [
    "-c", "model_context_window=500000", "-c", "model_auto_compact_token_limit=180000",
    "-c", "web_search='disabled'", "-c", "features.apps=false",
    "-c", "agents.enabled=false", "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false",
  ]);
});
