#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { CAIRN_COMMANDS, type CommandReference, type CommandUser } from "../src/command-help.ts";
import { CAIRN_TOOLS } from "../src/tool-help.ts";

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
  const tools = Object.entries(CAIRN_TOOLS).map(([name, { description, access }]) => {
    const restriction = "restriction" in access ? ` ${access.restriction}` : "";
    return `| \`${name}\` | ${description} | ${access.users}.${restriction} | ${access.machine === "host" ? "host only" : access.machine} |`;
  });
  return ["<!-- Generated from packages/contract/src/command-help.ts and tool-help.ts with pnpm --filter @cairn/contract generate. -->",
    "# Commands", "", "Find Cairn commands and MCP tools and who can use them.", "", "## Commands", "",
    "A command can refuse for other reasons and will say why.", "",
    "| Command | What it does | Who can use it | Machine |", "| --- | --- | --- | --- |", ...table,
    "", "## MCP tools", "", "The host checks each call. Some sessions list fewer tools. Some tools need an agent pane that a shared server cannot verify.", "",
    "| Tool | What it does | Who can use it | Machine |", "| --- | --- | --- | --- |", ...tools,
    "", "## Used by Cairn itself", "", ...internal, ""].join("\n");
}

export function checkCommandReference(actual: string, expected: string): boolean {
  return actual === expected;
}
