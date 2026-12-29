#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { globSync } from "node:fs";
import { defaultTestConcurrency, readTestConcurrency, readTestTimeout } from "../../../../scripts/run-package-tests.mts";
import { TEST_REPORT_OPTIONS } from "../../../../scripts/test-file-junit.mts";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ViteDevServer } from "vite";

import { describeBrowserHarnessPlugins } from "./browser-harness-plugins.mts";
import {
  createSharedWebTestViteServer,
  createWebTestServerDiagnostics,
  validateWebTestServerUrl,
  writeWebTestServerDiagnostics,
} from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";
import { endWebTestRunner, tolerateLostReader } from "./web-test-exit.mts";
import {
  buildStorybook,
  SHARED_STORYBOOK_DIRECTORY_ENV,
  SHARED_STORYBOOK_NONCE_ENV,
} from "./storybook-build.mts";
import {
  needsStorybookBuild,
  readWebTestPlan,
  recordEmptyPlan,
  STORYBOOK_STORY_FILES_ENV,
} from "./web-test-plan.mts";

interface WebPackageJson {
  readonly dependencies: Record<string, string>;
}

const requestedTestFiles = process.argv.slice(2);
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let runnerExitCode = 0;
let optimizedDependencies: string[] = [];

// The source has imports that a bare package name does not cover; Vite would otherwise serve the raw CommonJS file, which has no default export.
const optimizedDeepImports = ["elkjs/lib/elk-api.js"];

const browserModuleWarmupPaths = [
  ...describeBrowserHarnessPlugins().map(({ publicId }) => publicId),
  "/node_modules/.vite/deps/react.js",
  "/node_modules/.vite/deps/react-dom_client.js",
  "/src/features/corpus/aidb-view.tsx",
  "/src/features/corpus/adapters/nav-context.tsx",
  "/src/features/corpus/adapters/shell-context.tsx",
  "/src/features/corpus/state.ts",
  "/src/features/corpus/adapters/store.ts",
];

// Vite can set NODE_ENV while configuring this server; child builds need the caller's value.
const inheritedTestEnvironment = { ...process.env };
let viteServer: ViteDevServer | undefined;
let commandProcess: ChildProcess | undefined;
let receivedSignal: NodeJS.Signals | undefined;
let sharedStorybookDirectory: string | undefined;
const storybookRunNonce = randomUUID();
const webTestServerDiagnostics = createWebTestServerDiagnostics();

function interruptWebTests(signal: NodeJS.Signals): void {
  receivedSignal = signal;
  commandProcess?.kill(signal);
}

const onSigint = (): void => interruptWebTests("SIGINT");
const onSigterm = (): void => interruptWebTests("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

async function waitForOptimizedClientDependencies(
  server: ViteDevServer,
): Promise<void> {
  const clientOptimizer = server.environments.client.depsOptimizer;
  if (clientOptimizer === undefined) {
    throw new Error("Shared Vite server did not expose a client dependency optimizer");
  }
  if (clientOptimizer.scanProcessing !== undefined) {
    await clientOptimizer.scanProcessing;
  }

  await Promise.all(optimizedDependencies.map(async (dependencyName) => {
    const dependencyInfo = [
      clientOptimizer.metadata.optimized[dependencyName],
      clientOptimizer.metadata.discovered[dependencyName],
    ].filter((info) => info !== undefined);
    if (dependencyInfo.length === 0) {
      throw new Error(`Shared Vite server did not optimize required dependency: ${dependencyName}`);
    }
    await Promise.all(
      dependencyInfo.map(async (info) => {
        if (info.processing !== undefined) {
          await info.processing;
        }
      }),
    );
  }));

  for (const dependencyName of optimizedDependencies) {
    const optimizedDependency = clientOptimizer.metadata.optimized[dependencyName];
    if (optimizedDependency === undefined) {
      throw new Error(`Shared Vite server did not optimize required dependency: ${dependencyName}`);
    }
    await access(optimizedDependency.file);
  }
  process.stdout.write(`WEB_TEST_VITE_OPTIMIZER_READY count=${optimizedDependencies.length}\n`);
}

async function warmBrowserModules(
  server: ViteDevServer,
): Promise<void> {
  const serverAddress = server.httpServer?.address();
  if (
    serverAddress === undefined
    || serverAddress === null
    || typeof serverAddress === "string"
  ) {
    throw new Error("Shared Vite server did not expose a numeric address for module warm-up");
  }
  const serverOrigin = `http://127.0.0.1:${String(serverAddress.port)}`;
  await Promise.all(browserModuleWarmupPaths.map(async (modulePath) => {
    const response = await fetch(`${serverOrigin}${modulePath}`);
    if (!response.ok) {
      throw new Error(
        `Shared Vite module warm-up failed for ${modulePath}: HTTP ${String(response.status)}`,
      );
    }
    await response.arrayBuffer();
  }));
  process.stdout.write(`WEB_TEST_VITE_MODULE_WARMUP count=${browserModuleWarmupPaths.length}\n`);
}

try {
  // Browser test files each drive a page, so the web suite runs fewer at once than package suites.
  const webTestConcurrency = readTestConcurrency(inheritedTestEnvironment, ["CAIRN_WEB_TEST_CONCURRENCY", "CAIRN_TEST_CONCURRENCY"], defaultTestConcurrency(2));
  // Explicit test files on the command line win over a CI plan.
  const webTestPlan = requestedTestFiles.length > 0 ? undefined : readWebTestPlan(inheritedTestEnvironment);
  const testFileArguments = requestedTestFiles.length > 0 ? requestedTestFiles : webTestPlan?.testFiles ?? globSync("test/*.test.mts", { cwd: webRoot }).map((file) => file.replaceAll("\\", "/")).sort();
  if (webTestPlan !== undefined) {
    process.stdout.write(
      `WEB_TEST_PLAN suite=${webTestPlan.suite} files=${String(webTestPlan.testFiles.length)} source=${webTestPlan.source}\n`,
    );
    for (const line of webTestPlan.lines) {
      process.stdout.write(`${line}\n`);
    }
  }
  const storybookNeeded = needsStorybookBuild(webRoot, requestedTestFiles, webTestPlan);
  const childTestEnvironment: NodeJS.ProcessEnv = { ...inheritedTestEnvironment };
  const storybookBuildEnvironment: NodeJS.ProcessEnv = { ...inheritedTestEnvironment };
  const plannedStorybookStoryFiles = webTestPlan?.storybookStoryFiles ?? null;
  if (plannedStorybookStoryFiles !== null && plannedStorybookStoryFiles.length > 0) {
    storybookBuildEnvironment[STORYBOOK_STORY_FILES_ENV] = JSON.stringify(plannedStorybookStoryFiles);
  }
  // Index completeness uses the same selection as the build, including a selection from a CI plan.
  childTestEnvironment[STORYBOOK_STORY_FILES_ENV] = storybookBuildEnvironment[STORYBOOK_STORY_FILES_ENV];
  if (testFileArguments.length === 0) {
    if (webTestPlan === undefined) throw new Error("No web test files match test/*.test.mts");
    process.stdout.write("WEB_TEST_PLAN_EMPTY no web test file runs for this plan\n");
    recordEmptyPlan(inheritedTestEnvironment.RUNNER_TEMP);
  } else {
    const webPackage = JSON.parse(
      await readFile(resolve(webRoot, "package.json"), "utf8"),
    ) as WebPackageJson;
    optimizedDependencies = Object.entries(webPackage.dependencies)
      .filter(([, version]) => version !== "workspace:*")
      .map(([dependencyName]) => dependencyName);
    if (optimizedDependencies.length === 0) {
      throw new Error("Web package dependencies were empty; Vite cannot pre-optimize browser tests");
    }
    optimizedDependencies.push("react-dom/client", ...optimizedDeepImports);

    let storybookBuildPromise: Promise<void> = Promise.resolve();
    if (storybookNeeded) {
      sharedStorybookDirectory = await mkdtemp(join(tmpdir(), "cairn-web-test-storybook-"));
      const storybookBuildStartedAt = Date.now();
      // One build for all story tests: concurrent per-file builds timed out under load.
      storybookBuildPromise = buildStorybook(sharedStorybookDirectory, {
        nonce: storybookRunNonce,
        environment: storybookBuildEnvironment,
      }).then(() => {
        process.stdout.write(
          `WEB_TEST_STORYBOOK_BUILT ms=${String(Date.now() - storybookBuildStartedAt)} dir=${sharedStorybookDirectory ?? ""}\n`,
        );
      });
    } else {
      process.stdout.write("WEB_TEST_STORYBOOK_SKIPPED no planned test file visits a story\n");
    }

    let startupExceededCeiling = false;
    let startupTimer: NodeJS.Timeout | undefined;
    const viteStartupPromise = (async () => {
      const server = await createSharedWebTestViteServer(
        webRoot,
        webTestServerDiagnostics,
        optimizedDependencies,
      );
      viteServer = server;
      if (startupExceededCeiling) {
        await server.close();
        return;
      }
      await server.listen();
      await waitForOptimizedClientDependencies(server);
      await warmBrowserModules(server);
    })();
    const startupPromise = Promise.all([viteStartupPromise, storybookBuildPromise]);
    const startupTimeout = new Promise<never>((resolveStartup, rejectStartup) => {
      void resolveStartup;
      startupTimer = setTimeout(() => {
        startupExceededCeiling = true;
        rejectStartup(new Error(
          `Vite start-up or the Storybook build exceeded WEB_TEST_HANG_CEILING_MS (${WEB_TEST_HANG_CEILING_MS}ms)`,
        ));
      }, WEB_TEST_HANG_CEILING_MS);
    });
    try {
      await Promise.race([startupPromise, startupTimeout]);
    } finally {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
      }
    }

    if (receivedSignal !== undefined) {
      runnerExitCode = receivedSignal === "SIGINT" ? 130 : 143;
    } else if (viteServer === undefined) {
      throw new Error("Shared Vite server startup completed without a server");
    } else {
      const serverAddress = viteServer.httpServer?.address();
      if (
        serverAddress === undefined
        || serverAddress === null
        || typeof serverAddress === "string"
      ) {
        throw new Error("Shared Vite server did not expose a numeric address");
      }
      const webTestServerUrl = validateWebTestServerUrl(
        `http://127.0.0.1:${String(serverAddress.port)}`,
      );
      process.stdout.write(`WEB_TEST_VITE_SERVER_STARTED ${webTestServerUrl}\n`);
      for (const harness of describeBrowserHarnessPlugins()) {
        process.stdout.write(
          `WEB_TEST_HARNESS plugin=${harness.pluginName} publicId=${harness.publicId} virtualId=${harness.virtualId.replace("\0", "\\0")}\n`,
        );
      }
      // The touch-target sweep competes for CPU with the other browser files when their file deadlines overlap.
      const batchLocalSweeps = requestedTestFiles.length === 0 && webTestPlan === undefined;
      const storySweeps = batchLocalSweeps ? ["test/touch-targets-stories.test.mts"] : [];
      const batches = [testFileArguments.filter((file) => !storySweeps.includes(file)), ...storySweeps.filter((file) => testFileArguments.includes(file)).map((file) => [file])];
      webTestServerDiagnostics.recording = true;
      for (const [index, batch] of batches.filter((batch) => batch.length > 0).entries()) {
        commandProcess = spawn(process.execPath, [
          `--import=${pathToFileURL(resolve(webRoot, "../../scripts/test-process-guard.mts")).href}`,
          "--test",
          `--test-timeout=${readTestTimeout()}`,
          `--test-concurrency=${webTestConcurrency}`,
          "--test-reporter=tap",
          "--test-reporter-destination=stdout",
          `--test-reporter=${pathToFileURL(resolve(webRoot, "test/support/web-test-progress.mts")).href}`,
          "--test-reporter-destination=stdout",
          ...TEST_REPORT_OPTIONS,
          ...batch,
        ], {
          cwd: webRoot,
          env: {
            ...childTestEnvironment,
            CAIRN_WEB_TEST_BATCH: batchLocalSweeps ? String(index + 1) : "0",
            CAIRN_WEB_TEST_SERVER_URL: webTestServerUrl,
            ...(sharedStorybookDirectory === undefined
              ? {}
              : {
                  [SHARED_STORYBOOK_DIRECTORY_ENV]: sharedStorybookDirectory,
                  [SHARED_STORYBOOK_NONCE_ENV]: storybookRunNonce,
                }),
          },
          stdio: "inherit",
          windowsHide: true,
        });
        const failure = webTestServerDiagnostics.failure.signal;
        try {
          const [exitCode] = await once(commandProcess, "close", { signal: failure }) as [number | null];
          runnerExitCode ||= exitCode ?? 1;
        } catch (error: unknown) {
          throw failure.aborted ? failure.reason : error;
        }
        if (receivedSignal !== undefined) {
          runnerExitCode = receivedSignal === "SIGINT" ? 130 : 143;
          break;
        }
      }
    }
  }
} catch (error: unknown) {
  process.stderr.write(`WEB_TEST_RUNNER_ERROR ${String(error)}\n`);
  runnerExitCode = 1;
} finally {
  if (commandProcess !== undefined) tolerateLostReader();
  webTestServerDiagnostics.recording = false;
  if (commandProcess !== undefined && commandProcess.exitCode === null && commandProcess.signalCode === null) {
    commandProcess.kill("SIGTERM");
    await once(commandProcess, "close");
  }
  if (viteServer !== undefined) {
    try {
      await viteServer.close();
      process.stdout.write("WEB_TEST_VITE_SERVER_CLOSED\n");
    } catch (error: unknown) {
      process.stderr.write(`WEB_TEST_VITE_SERVER_CLOSE_ERROR ${String(error)}\n`);
      runnerExitCode = 1;
    }
  }
  if (sharedStorybookDirectory !== undefined) {
    await rm(sharedStorybookDirectory, { force: true, recursive: true });
  }
  if (runnerExitCode !== 0) {
    writeWebTestServerDiagnostics(
      runnerExitCode,
      webTestServerDiagnostics,
      (summary) => process.stderr.write(summary),
    );
  }
  process.exitCode = runnerExitCode;
  process.removeListener("SIGINT", onSigint);
  process.removeListener("SIGTERM", onSigterm);
  // A failed start-up can leave the Storybook build running, so only a run with a test batch is ended here.
  if (commandProcess !== undefined) endWebTestRunner(runnerExitCode);
}
