import assert from "node:assert/strict";
import test from "node:test";
import { joinLinks } from "../src/repository-join.ts";
import { presentAddress, readUnjoined, repositoryNames } from "../src/repository-names.ts";

const link = { githubId: 7, present: "now/app", first: "was/app", names: ["was/app", "mid/app", "now/app"] };
const names = repositoryNames([link]);
const addressed = (externalId: string) => ({ prRef: { connectionId: "github-work", externalId } });
const ids = (links: readonly { prRef: { externalId: string } }[]) => links.map(({ prRef }) => prRef.externalId);
const answering = (number: number | undefined) => {
  const asked: string[][] = [];
  return { asked, ask: (repository: string, present: string) => { asked.push([repository, present]); return Promise.resolve(number); } };
};

void test("one ticket with both addresses of a renamed repository holds one pull request, filed under the first name", async () => {
  const { asked, ask } = answering(7);
  const joined = await joinLinks([addressed("now/app#42"), addressed("was/app#42")], [], names, ask);
  assert.deepEqual([ids(joined), asked], [["was/app#42"], [["was/app", "now/app"]]]);
  assert.deepEqual(joined[0]!.addresses, ["now/app#42", "was/app#42"]);
});

void test("a new link to another repository that took a former name does not join the pull request filed under it", async () => {
  const joined = await joinLinks([addressed("was/app#42")], [], names, answering(8).ask);
  const [only] = ids(joined);
  assert.notEqual(only, "was/app#42");
  assert.deepEqual([readUnjoined(only!), presentAddress(only!, names)], [{ address: "was/app#42", why: "mismatch" }, "was/app#42"]);
});

void test("a former name GitHub cannot be asked about waits, and is asked again at the next read", async () => {
  const waiting = await joinLinks([addressed("mid/app#3")], [], names, answering(undefined).ask);
  assert.equal(readUnjoined(ids(waiting)[0]!)?.why, "waiting");
  assert.deepEqual(ids(await joinLinks([addressed("mid/app#3")], waiting, names, answering(7).ask)), ["was/app#3"]);
});

void test("an address a ticket already holds is not asked about again, joined or refused", async () => {
  const held = await joinLinks([addressed("mid/app#3")], [], names, answering(7).ask);
  const { asked, ask } = answering(8);
  assert.deepEqual(ids(await joinLinks([addressed("mid/app#3")], held, names, ask)), ["was/app#3"]);
  assert.deepEqual(ids(await joinLinks([addressed("was/app#4")], [addressed("was/app#4")], names, ask)), ["was/app#4"]);
  const refused = await joinLinks([addressed("was/app#5")], [], names, ask);
  assert.deepEqual(await joinLinks([addressed("was/app#5")], refused, names, ask), refused);
  assert.deepEqual(asked, [["was/app", "now/app"]]);
});

void test("an address of a repository with no link is left as it is and not asked about", async () => {
  const { asked, ask } = answering(8);
  const given = [addressed("other/app#1")];
  const [beside] = await joinLinks([...given, addressed("now/app#2")], [], names, ask);
  assert.deepEqual([beside, await joinLinks(given, [], repositoryNames(), ask), asked], [given[0], given, []]);
});

void test("an address filed by translation does not vouch for the same address under the filing name", async () => {
  const held = await joinLinks([addressed("now/app#42")], [], names, answering(8).ask);
  const joined = await joinLinks([addressed("now/app#42"), addressed("was/app#42")], held, names, answering(8).ask);
  assert.deepEqual(ids(joined).map((id) => readUnjoined(id)?.why), [undefined, "mismatch"]);
});

void test("a list with no linked repository is handed back as it came, repeats included", async () => {
  const given = [addressed("other/app#1"), addressed("other/app#1")];
  assert.deepEqual(await joinLinks(given, [], names, answering(7).ask), given);
});
