import assert from "node:assert/strict";
import test from "node:test";
import { checkPrMetadata, checkPrTitle, runPrMetadata } from "./pr-metadata.mts";

const title = "fix(web): auto-clear and restyle finished machine update confirmations (CAI-7954)";
const link = "https://linear.app/example/issue/CAI-7954";

void test("PR titles accept the required format and reject malformed titles", () => {
  assert.equal(checkPrTitle(title), "CAI-7954");
  const accepted = [title, "chore: allowlist fixture update (CAI-7971)", "feat(web/ui-1.test_2)!: change behavior (CAI-123)", "fix!: x (CAI-1)"];
  for (const value of accepted) assert.ok(checkPrTitle(value), value);
  const rejected = ["other: summary (CAI-1)", "summary (CAI-1)", "CAI-1: summary", "fix: summary", "fix: summary (CAI-1) (CAI-2)", "fix(Web): summary (CAI-1)", "fix(-web): summary (CAI-1)", " fix: summary (CAI-1)", "fix: summary (CAI-1) ", "fix:  summary (CAI-1)", "fix:  (CAI-1)", "fix: summary (CAI-1)\n", "fix: summary (CAI-0)", "fix: summary (CAI-007)"];
  for (const value of rejected) assert.equal(checkPrTitle(value), undefined, value);
});

void test("PR bodies require a matching Linear link outside fenced code", () => {
  for (const body of [link, `[ticket](${link})`, `<${link}>`, `${link}.`, `${link}!`, `${link}:`, `*${link}`, `"${link}`, `:${link}`, `>${link}`, `${link}/issue-name`, `${link}?view=detail#section`, link.replace("/example/", "/team-42/"), `~~~\n${link}\n~~~\n${link}`, `\`<!--\` ${link}`, `\`\`code\`\n${link}`, `\`\`\`bad\`info\n${link}`]) {
    assert.deepEqual(checkPrMetadata(title, body), [], body);
  }
  for (const body of ["", "https://linear.app/example/issue/CAI-795", "https://linear.app/example/issue/CAI-79540", link.replace("/example/", "/-team/"), link.replace("/example/", "/Team/"), `${link}extra`, `${link}.extra`, `\`\`\`md\n${link}\n\`\`\``, `> \`\`\`\n> ${link}\n> \`\`\``, `~~~~\n${link}\n~~~\n${link}\n~~~~`, `\`${link}\``, `\`see ${link} here\``, `<!-- ${link} -->`, `fix: \`\`see ${link}\` here\`\``]) {
    assert.match(checkPrMetadata(title, body).join("\n"), /PR body must link/u, body);
  }
  assert.equal(checkPrMetadata("bad title", "").length, 2);
  assert.equal(checkPrMetadata("bad title", link).length, 1);
  assert.equal(checkPrMetadata("bad title", link.replace("CAI-7954", "CAI-0")).length, 2);
});

void test("PR event handling skips other events and rejects malformed payloads", () => {
  const run = (eventName: string | undefined, eventPath: string | undefined, event: unknown) => runPrMetadata({ eventName, eventPath, read: () => JSON.stringify(event) });
  assert.equal(run("push", "event.json", { pull_request: { title, body: link } }), null);
  assert.equal(run("merge_group", "event.json", { pull_request: { title, body: link } }), null);
  assert.equal(run("pull_request", undefined, {}), null);
  assert.deepEqual(run("pull_request", "event.json", { pull_request: { title, body: link } }), []);
  assert.match(run("pull_request", "event.json", { pull_request: { title, body: null } })!.join("\n"), /PR body must link/u);
  assert.throws(() => run("pull_request", "event.json", "invalid"), /Invalid GitHub event/u);
  for (const payload of [{}, { pull_request: null }, { pull_request: { body: link } }, { pull_request: { title: 1, body: link } }, { pull_request: { title } }, { pull_request: { title, body: 7 } }]) {
    assert.throws(() => run("pull_request", "event.json", payload), /PR event/u, JSON.stringify(payload));
  }
});
