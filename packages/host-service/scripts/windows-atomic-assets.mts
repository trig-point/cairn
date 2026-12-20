#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ATOMIC_JOB_SOURCE } from "../src/windows-atomic-job.ts";
import { ATOMIC_GUARDIAN_SOURCE } from "../src/windows-atomic-guardian.ts";
import { ATOMIC_LAUNCHER_SOURCE } from "../src/windows-atomic-launcher.ts";
import { ATOMIC_SESSION_SOURCE } from "../src/windows-atomic-session.ts";
import { TASK_HOST_SOURCE } from "../src/windows-task-host.ts";
import { PE_MACHINE_X64, PE_SUBSYSTEM_WINDOWS_GUI, peHeader } from "./windows-pe-header.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdk = "10.0.400";
const references = { "Microsoft.NETFramework.ReferenceAssemblies": "1.0.3", "Microsoft.NETFramework.ReferenceAssemblies.net48": "1.0.3" };
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
/** Source keys are file names, except the host key, which stands for its file without the extension. */
const sourceFile = (key: string): string => key.endsWith(".cs") ? key : `${key}.cs`;

/** One pinned executable: its sources, how it is compiled and where its manifest, metadata and bytes live. */
interface Asset {
  directory: string;
  executable: string;
  metadataFile: string;
  metadataExport: string;
  sources: ReadonlyMap<string, string>;
  main: string;
  target: "exe" | "winexe";
  pathmap: string;
  win32Manifest?: string;
  /** The PE subsystem the bytes must carry, when the asset pins one. */
  subsystem?: typeof PE_SUBSYSTEM_WINDOWS_GUI;
  report: string;
  manifest(inputs: { sourceDigests: Record<string, string>; compiler: string; sha256: string }): object;
}

const assets: readonly Asset[] = [
  {
    report: "Windows atomic assets", directory: "windows-atomic", executable: "cairn-atomic-launcher.exe",
    metadataFile: "src/windows-atomic-metadata.ts", metadataExport: "WINDOWS_ATOMIC_METADATA",
    sources: new Map([
      ["native.cs", ATOMIC_JOB_SOURCE],
      ["guardian.cs", `using System;\nusing System.ComponentModel;\nusing System.Runtime.InteropServices;\nusing System.Text;\n${ATOMIC_GUARDIAN_SOURCE}`],
      ["session.cs", ATOMIC_SESSION_SOURCE],
      ["launcher.cs", ATOMIC_LAUNCHER_SOURCE],
    ]),
    main: "CairnAtomicLauncher", target: "exe", pathmap: "/cairn/windows-atomic",
    manifest: ({ sourceDigests, compiler, sha256 }) => ({
      protocolVersion: 1, assetVersion: 2, architecture: "x64", framework: "net48",
      sourceRevision: "eeb0966b0fffcea543f0a02bd2d2af1516acfcd9", sourceDigests,
      sdk, compiler, references, executable: "cairn-atomic-launcher.exe", sha256,
    }),
  },
  {
    report: "Windows task host asset", directory: "windows-task-host", executable: "cairn-task-host.exe",
    metadataFile: "src/windows-task-host-metadata.ts", metadataExport: "WINDOWS_TASK_HOST_METADATA",
    sources: new Map([["host", TASK_HOST_SOURCE]]),
    main: "CairnTaskHost", target: "winexe", pathmap: "/cairn/windows-task-host", subsystem: PE_SUBSYSTEM_WINDOWS_GUI,
    win32Manifest: "\uFEFF" + `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>

<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="${[1, 0, 0, 0].join(".")}" name="${["MyApplication", "app"].join(".")}"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v2">
    <security>
      <requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`.replaceAll("\n", "\r\n"),
    manifest: ({ sourceDigests, compiler, sha256 }) => ({
      assetVersion: 1, architecture: "x64", framework: "net48", subsystem: "windows", sourceDigests,
      sdk, compiler, references, executable: "cairn-task-host.exe", sha256,
    }),
  },
];

const mode = process.argv[2] ?? "verify";
if (!["verify", "copy", "rebuild", "check"].includes(mode)) throw new Error("Expected verify, copy, rebuild or check");

function command(arguments_: string[], directory: string, environment: NodeJS.ProcessEnv): string {
  const result = spawnSync("dotnet", arguments_, { cwd: directory, env: environment, encoding: "utf8", timeout: 120_000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`dotnet ${arguments_[0]} failed: ${result.error?.message ?? result.stderr + result.stdout}`);
  return result.stdout.trim();
}

async function compileAll(): Promise<Map<Asset, { bytes: Buffer; compiler: string }>> {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-atomic-build-"));
  try {
    const environment = { ...process.env, NUGET_PACKAGES: join(scratch, "nuget"), DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1" };
    await mkdir(join(scratch, "references"));
    for (const name of ["references.csproj", "packages.lock.json", "global.json"]) {
      await copyFile(join(root, "scripts/windows-atomic-references", name), join(scratch, "references", name));
    }
    await copyFile(join(scratch, "references/global.json"), join(scratch, "global.json"));
    assert.equal(command(["--version"], scratch, environment), sdk, "Pinned SDK required");
    const sdkRow = command(["--list-sdks"], scratch, environment).split(/\r?\n/).find((row) => row.startsWith(`${sdk} [`));
    assert.ok(sdkRow, "Pinned SDK location missing");
    const compilerPath = join(sdkRow.slice(sdk.length + 2, -1), sdk, "Roslyn/bincore/csc.dll");
    command(["restore", "references/references.csproj", "--locked-mode"], scratch, environment);
    const referenceRoot = join(environment.NUGET_PACKAGES, "microsoft.netframework.referenceassemblies.net48/1.0.3/build/.NETFramework/v4.8");
    const compiler = command([compilerPath, "-version"], scratch, environment);
    const built = new Map<Asset, { bytes: Buffer; compiler: string }>();
    for (const asset of assets) {
      for (const [key, source] of asset.sources) await writeFile(join(scratch, sourceFile(key)), source);
      if (asset.win32Manifest !== undefined) await writeFile(join(scratch, "host.manifest"), asset.win32Manifest);
      command([compilerPath, "-noconfig", "-nostdlib", "-nologo", "-deterministic", `-target:${asset.target}`, "-platform:x64",
        `-main:${asset.main}`, `-out:${asset.executable}`, `-pathmap:${scratch}=${asset.pathmap}`,
        ...(asset.win32Manifest === undefined ? [] : ["-win32manifest:host.manifest"]),
        ...["mscorlib.dll", "System.dll", "System.Core.dll"].map((name) => `-reference:${join(referenceRoot, name)}`), ...[...asset.sources.keys()].map(sourceFile)], scratch, environment);
      built.set(asset, { bytes: await readFile(join(scratch, asset.executable)), compiler });
    }
    return built;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const rebuilt = mode === "rebuild" || mode === "check" ? await compileAll() : undefined;
for (const asset of assets) {
  const assetRoot = join(root, "assets", asset.directory);
  const metadataPath = join(root, asset.metadataFile);
  const sourceDigests = Object.fromEntries([...asset.sources].map(([name, source]) => [name, digest(source)]));
  const built = rebuilt?.get(asset);
  if (built) {
    const manifest = asset.manifest({ sourceDigests, compiler: built.compiler, sha256: digest(built.bytes) });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const metadataText = `export const ${asset.metadataExport} = ${JSON.stringify(manifest, null, 2)} as const;\n`;
    if (mode === "rebuild") {
      await mkdir(assetRoot, { recursive: true });
      await writeFile(join(assetRoot, asset.executable), built.bytes);
      await writeFile(join(assetRoot, "manifest.json"), manifestText);
      await writeFile(metadataPath, metadataText);
    } else {
      assert.deepEqual(await readFile(join(assetRoot, asset.executable)), built.bytes, "Rebuilt executable differs");
      assert.equal(await readFile(join(assetRoot, "manifest.json"), "utf8"), manifestText, "Rebuilt manifest differs");
      assert.equal(await readFile(metadataPath, "utf8"), metadataText, "Rebuilt metadata differs");
    }
  }
  const expected = (await import(pathToFileURL(metadataPath).href) as Record<string, { sourceDigests: unknown; sha256: string }>)[asset.metadataExport]!;
  assert.deepEqual(expected.sourceDigests, sourceDigests, "Source drift: rebuild Windows assets");
  assert.deepEqual(JSON.parse(await readFile(join(assetRoot, "manifest.json"), "utf8")), expected, "Asset manifest differs from pinned metadata");
  const bytes = await readFile(join(assetRoot, asset.executable));
  assert.equal(digest(bytes), expected.sha256, "Executable digest mismatch");
  if (asset.subsystem !== undefined) assert.deepEqual(peHeader(bytes), { machine: PE_MACHINE_X64, subsystem: asset.subsystem }, `${asset.executable} is not an x64 image with the expected subsystem`);
  if (mode === "copy") {
    const destination = resolve(root, "dist", asset.directory);
    await mkdir(destination, { recursive: true });
    for (const name of [asset.executable, "manifest.json"]) {
      await copyFile(join(assetRoot, name), join(destination, name));
      assert.deepEqual(await readFile(join(destination, name)), await readFile(join(assetRoot, name)), "Copied asset differs");
    }
  }
  console.log(`${asset.report} ${mode}: verified ${expected.sha256}`);
}
