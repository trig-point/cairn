import { mkdir, realpath } from "node:fs/promises";
import nodeTest, { type TestContext, type TestOptions } from "node:test";
import { inspectNativeFile, isPrivateNativeReading, withNativeFileHelper } from "@cairn/host-service";
import { powershellPrivacy, type WindowsPrivacy } from "../../src/model-gateway/windows-privacy.ts";

export { makePrivateFixtureDirectory, profileScratchParent, setFixturePrivacy } from "../../../../test-support/fixture-privacy.mts";

export const fixtureWindowsPrivacy: WindowsPrivacy = {
  makePrivateDirectory: async (path) => {
    await mkdir(path, { recursive: true, mode: 0o700 });
    return isPrivateNativeReading(await inspectNativeFile(path, "directory"), await realpath(path));
  },
  fileIsPrivate: async (path) => isPrivateNativeReading(await inspectNativeFile(path, "file"), await realpath(path)),
  writePrivateFile: (path, text) => powershellPrivacy().writePrivateFile(path, text),
};

type FixtureBody = (context: TestContext) => void | Promise<void>;
export function privateFixtureTest(name: string, body: FixtureBody): Promise<void>;
export function privateFixtureTest(name: string, options: TestOptions, body: FixtureBody): Promise<void>;
export function privateFixtureTest(name: string, options: TestOptions | FixtureBody, body?: FixtureBody): Promise<void> {
  const work = typeof options === "function" ? options : body;
  if (work === undefined) throw new Error("fixture test needs a body");
  return nodeTest(name, typeof options === "function" ? {} : options, async context => await withNativeFileHelper(async () => await work(context)));
}
