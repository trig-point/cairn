#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { CAIRN_COMMANDS, type CommandReference, type CommandUser } from "../src/command-help.ts";

export const commandReferencePath = fileURLToPath(new URL("../../../docs/wiki/commands.md", import.meta.url));
const userText: Record<CommandUser, string> = {
  operator: "you",
  director: "director",
  orchestrator: "orchestrator",
  lane: "lane",
  "anyone on this machine": "anyone on this machine",
};

export function renderCommandReference(commands: ReadonlyMap<string, CommandReference> = CAIRN_COMMANDS): string {
  const table: string[] = [];
  const internal: string[] = [];
  for (const [name, [description, , users, machine, details]] of commands) {
    if (users === undefined || machine === undefined) throw new Error(`Missing access for cairn ${name}`);
    if (details?.kind === "internal") {
      internal.push(`- \`cairn ${name}\`: ${description}`);
    } else {
      const access = [users.map(user => userText[user]).join(", "), details?.text].filter(Boolean).join(". ");
      table.push(`| \`cairn ${name}\` | ${description} | ${access} | ${machine === "host" ? "host only" : machine} |`);
    }
  }
  return ["<!-- Generated from packages/contract/src/command-help.ts with pnpm --filter @cairn/contract generate. -->",
    "# Commands", "", "Find Cairn commands and who can use them.", "", "## Commands", "",
    "A command can refuse for other reasons and will say why.", "",
    "| Command | What it does | Who can use it | Machine |", "| --- | --- | --- | --- |", ...table,
    "", "## Used by Cairn itself", "", ...internal, ""].join("\n");
}

export function checkCommandReference(actual: string, expected: string): boolean {
  return actual === expected;
}
