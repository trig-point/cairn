import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { queryPublicCertificates } from "../src/herdr-signing/public-query.ts";

void test("public-only partial query distinguishes empty, same-name certificate and malformed/missing data", async () => {
  for (const names of [[], ["different"], ["herdr local code signing"]]) {
    const result = await queryPublicCertificates((request) => Promise.resolve({ code: 0, stdout: request.arguments.includes("-e") && request.arguments.some((argument) => argument.includes("SecItemCopyMatching")) ? JSON.stringify({ names }) : '{"status":7}', stderr: "" }), ["/fixture/keychain"]);
    assert.equal(result, names.includes("herdr local code signing") ? "incomplete" : "empty");
  }
  for (const output of ["", "{}", '{"names":[1]}', '{"names":[],"error":0}', '{"error":-25308}']) {
    await assert.rejects(queryPublicCertificates((request) => Promise.resolve({ code: 0, stdout: request.arguments.some((argument) => argument.includes("SecItemCopyMatching")) ? output : '{"status":7}', stderr: "" }), ["/fixture/keychain"]), /identity-creation-not-admitted/);
  }
  let calls = 0;
  await assert.rejects(queryPublicCertificates(() => { calls++; return Promise.resolve({ code: 0, stdout: '{"status":2}', stderr: "" }); }, ["/fixture/keychain"]), /identity-discovery-incomplete/);
  assert.equal(calls, 1);
});





void test("no herdr-signing script disables session-wide keychain interaction", () => {
  const directory = new URL("../src/herdr-signing/", import.meta.url);
  const hits: string[] = [];
  for (const filename of readdirSync(directory).filter((entry) => entry.endsWith(".ts"))) {
    const source = ts.createSourceFile(filename, readFileSync(new URL(filename, directory), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if ((ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) && node.text.includes("SecKeychainSetUserInteractionAllowed")) hits.push(filename);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(hits, []);
});
