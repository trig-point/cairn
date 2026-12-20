#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";

import { loadConfig } from "@cairn/contract/config";

import {
  EXIT_DIFFERENCES,
  EXIT_UNREACHABLE,
  EXIT_VERIFIED,
  runCorpusManifest,
  type CorpusManifestIo,
} from "./corpus-manifest.mts";
import { isMainModule } from "./main-module.mts";

export const EXIT_UNOBSERVED = 4;

const FIXTURE_FLAG = "--fixture";
const MANIFEST_FILE_NAME = "manifest.json";
const CHECKOUT_DIRECTORY_NAME = "checkout";

export type VerificationPaths = Readonly<{
  manifestPath: string;
  checkoutRoot: string;
}>;

/** Keeps create-only manifest evidence beside the checkout. */
export function configuredVerificationPaths(corpusRoot: string): VerificationPaths {
  const checkoutRoot = resolve(corpusRoot);
  return {
    manifestPath: join(dirname(checkoutRoot), MANIFEST_FILE_NAME),
    checkoutRoot,
  };
}

export function fixtureVerificationPaths(fixtureDirectory: string): VerificationPaths {
  const resolvedFixtureDirectory = resolve(fixtureDirectory);
  return {
    manifestPath: join(resolvedFixtureDirectory, MANIFEST_FILE_NAME),
    checkoutRoot: join(resolvedFixtureDirectory, CHECKOUT_DIRECTORY_NAME),
  };
}

function unobservedError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function verifyPaths(paths: VerificationPaths, io: CorpusManifestIo): Promise<number> {
  let engineError = "";
  const engineExitCode = await runCorpusManifest(
    ["verify", paths.manifestPath, paths.checkoutRoot],
    {
      writeOut: io.writeOut,
      writeError: (text: string) => {
        engineError += text;
      },
    },
  );

  if (engineExitCode === EXIT_UNREACHABLE) {
    const reason = engineError.trim() || "corpus verification was not observed";
    io.writeError(`UNOBSERVED ${reason}\n`);
    return EXIT_UNOBSERVED;
  }
  if (engineExitCode === EXIT_VERIFIED || engineExitCode === EXIT_DIFFERENCES) {
    return engineExitCode;
  }
  io.writeError(`UNOBSERVED corpus verifier returned unexpected exit code ${engineExitCode}\n`);
  return EXIT_UNOBSERVED;
}

async function resolveVerificationPaths(commandArguments: readonly string[]): Promise<VerificationPaths> {
  if (commandArguments.length === 0) {
    const config = await loadConfig();
    return configuredVerificationPaths(config.paths.corpusRoot);
  }
  if (
    commandArguments.length === 2 &&
    commandArguments[0] === FIXTURE_FLAG &&
    commandArguments[1] !== undefined &&
    commandArguments[1].length > 0
  ) {
    return fixtureVerificationPaths(commandArguments[1]);
  }
  throw new Error(`Usage: verify-corpus-manifest ${FIXTURE_FLAG} <fixture-directory>`);
}

export async function runVerifyCorpus(
  commandArguments: readonly string[],
  io: CorpusManifestIo,
): Promise<number> {
  try {
    const paths = await resolveVerificationPaths(commandArguments);
    return await verifyPaths(paths, io);
  } catch (error: unknown) {
    io.writeError(`UNOBSERVED ${unobservedError(error)}\n`);
    return EXIT_UNOBSERVED;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  process.exitCode = await runVerifyCorpus(process.argv.slice(2), {
    writeOut: (text: string) => void process.stdout.write(text),
    writeError: (text: string) => void process.stderr.write(text),
  });
}
