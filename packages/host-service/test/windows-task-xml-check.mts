import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote, runToolProcess } from "../src/windows-powershell.ts";
import { windowsTaskXmlPolicy } from "../src/windows-task-xml.ts";

const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
export const hasPowerShell = spawnSync(powerShell, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8", windowsHide: true }).status === 0;

// The cases go through a file: inline, a dozen documents pass Windows' 32,767-character command line.
export async function normalizeXmlCases(documents: Readonly<Record<string, string>>) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-task-xml-"));
  try {
    const casesPath = join(directory, "cases.json");
    await writeFile(casesPath, JSON.stringify(documents), "utf8");
    return await normalizeXmlCasesFrom(casesPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function normalizeXmlCasesFrom(casesPath: string) {
  const script = `${windowsTaskXmlPolicy}
$cases = ConvertFrom-Json ([IO.File]::ReadAllText(${quote(casesPath)}, [Text.Encoding]::UTF8))
$results = @{}
foreach ($property in $cases.PSObject.Properties) {
  try { $results[$property.Name] = @{ definition = (Normalize-CairnTask $property.Value) } }
  catch { $results[$property.Name] = @{ error = $_.Exception.Message } }
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $results -Compress -Depth 4))`;
  const result = await runToolProcess(powerShell, ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, { definition?: string; error?: string }>;
}

export function definitionFields(definition: string) {
  return Object.fromEntries(definition.split("\n").map((line) => {
    const separator = line.indexOf("=");
    assert.ok(separator > 0);
    return [line.slice(0, separator), Buffer.from(line.slice(separator + 1), "base64").toString("utf8")];
  }));
}

export async function nativeTaskXmlTest(context: import("node:test").TestContext, script: string) {
  await context.test("native parsed task XML has PT0S and restart on failure", { skip: hasPowerShell ? false : "PowerShell XML parser is required; coordinator native evidence covers this check" }, async () => {
    const encoded = /UTF8.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)\.Replace/u.exec(script)?.[1];
    assert.ok(encoded, "shared XML document is missing");
    const document = Buffer.from(encoded, "base64").toString("utf8").replaceAll("{{SID}}", "S-1-5-21-1-2-3-1001");
    const result = await normalizeXmlCases({ registered: document });
    assert.equal(result.registered?.error, undefined);
    const fields = definitionFields(result.registered?.definition ?? "");
    assert.equal(fields["Task/Settings/ExecutionTimeLimit"], "PT0S");
    assert.equal(fields["Task/Settings/RestartOnFailure/Count"], "999");
    assert.equal(fields["Task/Settings/RestartOnFailure/Interval"], "PT1M");
  });
}
