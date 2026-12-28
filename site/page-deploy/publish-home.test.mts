import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { html, parse, type DefaultTreeAdapterTypes } from "parse5";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN, PRODUCT_NAME } from "../../packages/contract/src/config-values.ts";
import { publishHome } from "./publish-home.mts";

const page = readFileSync(new URL("home/index.html", new URL("../", import.meta.url)), "utf8");
const repository = `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}`;

function assertLinksStay(elements: readonly DefaultTreeAdapterTypes.Element[], assertHere: (target: string) => void): void {
  for (const element of elements) {
    for (const { name, value } of element.attrs) {
      if (!["href", "src", "srcset", "action", "poster", "data"].includes(name)) continue;
      if (element.tagName !== "a" || value.startsWith("#")) assertHere(value);
      else if (value !== repository) {
        const file = value.startsWith(`${repository}/blob/main/`) ? value.slice(`${repository}/blob/main/`.length) : undefined;
        assert.ok(!value.includes("#"), `a place in another file cannot be checked: ${value}`);
        assert.ok(file !== undefined && existsSync(new URL(`../../${file}`, import.meta.url)), `not in the repository: ${value}`);
      }
    }
  }
}

void test("the front page links only into its repository and itself, loads nothing from outside, and is titled and described", () => {
  const elements: DefaultTreeAdapterTypes.Element[] = [];
  function visit(node: DefaultTreeAdapterTypes.Node): void {
    if ("tagName" in node) elements.push(node);
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(parse(page));
  const attribute = (element: DefaultTreeAdapterTypes.Element, name: string) => element.attrs.find(entry => entry.name === name)?.value;
  const ids = new Set(elements.map(element => attribute(element, "id")).filter(id => id !== undefined));
  const assertHere = (target: string) => assert.ok(target.startsWith("#") && ids.has(target.slice(1)), `no such place in the page: ${target}`);
  assertLinksStay(elements, assertHere);
  for (const [, target] of page.matchAll(/url\(\s*["']?([^"')]+)/gu)) if (!target!.startsWith("data:")) assertHere(target!);
  // Addresses written outside markup, such as in a script. An SVG namespace names a format and is never fetched.
  const written = page.replaceAll(`xmlns='${html.NS.SVG}'`, "").match(/(?:[a-z]+:)?\/\/\w[^\s"'`<>)]*/giu) ?? [];
  for (const address of written) assert.ok(address === repository || address.startsWith(`${repository}/`), `foreign address: ${address}`);
  assert.doesNotMatch(page, /@import|\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|\bimport\(|\{\{/u);
  const title = elements.find(element => element.tagName === "title")?.childNodes[0];
  assert.ok(title !== undefined && "value" in title && title.value.trim() !== "", "no title");
  const description = elements.find(element => element.tagName === "meta" && attribute(element, "name") === "description");
  assert.ok(description !== undefined && attribute(description, "content")?.trim(), "no description");
});

void test("publishing the front page does nothing until it is switched on, then uploads the page alone under the product's name", () => {
  const settings = { CAIRN_SITE_PAGES_PROJECT: "front", CAIRN_PAGES_DEPLOY_TOKEN: "token", CAIRN_CLOUDFLARE_ACCOUNT_ID: "account", CAIRN_DOWNLOADS_PAGE_HOST: "downloads", UNRELATED: "kept out" };
  const uploads: { args: readonly string[]; files: Record<string, string>; env: Record<string, string | undefined> }[] = [];
  const run = (_file: string, args: readonly string[], { cwd, env }: { cwd: string; env: Record<string, string | undefined> }) => {
    uploads.push({ args: args.slice(1), env, files: Object.fromEntries(readdirSync(cwd).map(name => [name, readFileSync(`${cwd}/${name}`, "utf8")])) });
  };
  for (const value of [undefined, "", "off", "ON", "1"]) assert.equal(publishHome({ ...settings, CAIRN_PUBLIC_SITE: value }, run), "off");
  for (const name of ["CAIRN_SITE_PAGES_PROJECT", "CAIRN_PAGES_DEPLOY_TOKEN", "CAIRN_CLOUDFLARE_ACCOUNT_ID", "CAIRN_DOWNLOADS_PAGE_HOST"]) {
    for (const value of [undefined, ""]) assert.throws(() => publishHome({ ...settings, CAIRN_PUBLIC_SITE: "on", [name]: value }, run), new RegExp(`${name} is not set`, "u"));
  }
  for (const host of ["front", "FRONT", ["Front", "pages", "invalid"].join(".")]) {
    assert.throws(() => publishHome({ ...settings, CAIRN_PUBLIC_SITE: "on", CAIRN_DOWNLOADS_PAGE_HOST: host }, run), /the download page's project/u);
  }
  assert.equal(uploads.length, 0);
  assert.equal(publishHome({ ...settings, CAIRN_PUBLIC_SITE: "on" }, run), "published");
  const [upload] = uploads;
  assert.ok(upload);
  assert.ok(page.includes("<title>%PRODUCT_NAME%</title>"));
  assert.deepEqual(upload.files, { "index.html": page.replaceAll("%PRODUCT_NAME%", PRODUCT_NAME) });
  assert.deepEqual(upload.args.slice(0, 2), ["pages", "deploy"]);
  assert.deepEqual(upload.args.slice(3), ["--project-name", "front", "--branch", "main"]);
  assert.equal(existsSync(upload.args[2]!), false, "the staged folder stays behind");
  assert.equal(upload.env.CLOUDFLARE_API_TOKEN, "token");
  assert.equal(upload.env.CLOUDFLARE_ACCOUNT_ID, "account");
  assert.equal("UNRELATED" in upload.env, false);
});
