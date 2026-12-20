#!/usr/bin/env node
import { runCommand } from "./benchmark/benchmark-command.ts";

process.exitCode = await runCommand(process.argv.slice(2), {
  env: process.env,
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
});
