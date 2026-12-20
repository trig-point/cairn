#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ASCII_EMIT, runScript } from "../packages/host-service/src/windows-powershell.ts";

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, apply: { type: "boolean" } } });
if (values["dry-run"] === values.apply) throw new Error("Choose --dry-run or --apply");
if (process.platform !== "win32") throw new Error("Run this on Windows");

const result = await runScript(undefined, "hide-windows-ci-runner", `${ASCII_EMIT}
${String.raw`
$name = 'github-runner-cairn-win'
$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
$before = Export-ScheduledTask -TaskName $name -TaskPath '\'
[xml]$definition = $before
$principal = $definition.Task.Principals.Principal
$action = $definition.Task.Actions.Exec
$hostPath = [IO.Path]::Combine([Environment]::SystemDirectory, 'conhost.exe')
if ($principal.LogonType -cne 'InteractiveToken' -or @($task.Actions).Count -ne 1 -or
    !$action.Command -or !$action.Arguments -or !$action.WorkingDirectory) { throw 'Unexpected runner definition' }
if (!(Test-Path -LiteralPath $hostPath -PathType Leaf)) { throw 'Console host missing' }
$changed = $action.Command -ine $hostPath
$shellPath = (Get-Process -Id $PID).Path
$command = $action.Command
$arguments = $action.Arguments
$invalidAction = 'Unexpected runner action'
if (!$changed) {
  $invalidAction = 'Unexpected console host arguments'
  if ($arguments -cnotmatch '^--headless +(?:"([^"]+)"|([^"\s]+))\s+(.+)$') { throw $invalidAction }
  $command = $Matches[1]
  if (!$command) { $command = $Matches[2] }
  $arguments = $Matches[3]
}
if (($command -ine $shellPath -and $command -ine [IO.Path]::GetFileName($shellPath)) -or
    $arguments -notmatch '(?i)(^|\s)-File\s+"?[^"]*\\run-forever\.ps1(?:"|\s|$)') { throw $invalidAction }
if ($changed) {
  $action.Arguments = '--headless "' + $shellPath + '" ' + $arguments
  $action.Command = $hostPath
}
`}
${values.apply ? String.raw`
if ($changed) {
  if ((Export-ScheduledTask -TaskName $name -TaskPath '\') -cne $before) { throw 'Runner definition changed' }
  Set-ScheduledTask -TaskName $name -TaskPath '\' -Action (
    New-ScheduledTaskAction -Execute $action.Command -Argument $action.Arguments -WorkingDirectory $action.WorkingDirectory
  ) | Out-Null
  $registered = Get-ScheduledTask -TaskName $name -TaskPath '\'
  if (@($registered.Actions).Count -ne 1 -or $registered.Actions[0].Execute -ine $action.Command -or
      $registered.Actions[0].Arguments -cne $action.Arguments -or $registered.Actions[0].WorkingDirectory -cne $action.WorkingDirectory -or
      $registered.Principal.UserId -cne $task.Principal.UserId -or $registered.Principal.LogonType -ne $task.Principal.LogonType) {
    throw 'Runner task read-back differs'
  }
}
` : ""}
Emit @{ before = $before; after = $definition.OuterXml }
`);
if ("failure" in result) throw new Error(result.failure.message);
const { before, after } = result.answer;
if (typeof before !== "string" || typeof after !== "string") throw new Error("Runner task definition missing");
console.log(`Before\n${before}\nAfter\n${after}`);
