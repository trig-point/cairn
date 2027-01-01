#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { AGENT_ROLES } from "../src/agent-role.ts";
import { CAIRN_COMMANDS, type CommandReference, type CommandUser } from "../src/command-help.ts";
import { CAIRN_TOOLS, isAgentToolListed } from "../src/tool-help.ts";

export const commandReferencePath = fileURLToPath(new URL("../../../docs/wiki/commands.md", import.meta.url));
const userText: Record<CommandUser, string> = {
  operator: "you",
  director: "director",
  orchestrator: "orchestrator",
  lane: "lane",
  "anyone on this machine": "anyone on this machine",
};

function machineText(machine: string): string {
  return machine === "host" ? "host only" : machine;
}

export function renderCommandReference(commands: ReadonlyMap<string, CommandReference> = CAIRN_COMMANDS): string {
  const table: string[] = [];
  const internal: string[] = [];
  for (const [name, [description, , users, machine, details]] of commands) {
    if (users === undefined || machine === undefined) throw new Error(`Missing access for cairn ${name}`);
    if (details?.kind === "internal") {
      internal.push(`- \`cairn ${name}\`: ${description}`);
    } else {
      const access = [users.map(user => userText[user]).join(", "), details?.text].filter(Boolean).join(". ");
      table.push(`| \`cairn ${name}\` | ${description} | ${access} | ${machineText(machine)} |`);
    }
  }
  const tools: string[] = [];
  for (const [name, { description, access, listing }] of Object.entries(CAIRN_TOOLS)) {
    if (listing === "internal") {
      internal.push(`- \`${name}\`: ${description}. ${access.users} on ${access.machine === "host" ? "the host" : access.machine}.`);
      continue;
    }
    const roles = [...AGENT_ROLES, undefined, "other role"].filter(role => listing === "corpus"
      || isAgentToolListed(listing.roles, "hideFromOtherRoles" in listing ? listing.hideFromOtherRoles : undefined, role));
    const listed = roles.map(role => role ?? "no role").join(", ");
    const restriction = "restriction" in access ? ` ${access.restriction}` : "";
    tools.push(`| \`${name}\` | ${description} | ${access.users}.${restriction} | ${listed} | ${machineText(access.machine)} |`);
  }
  return ["<!-- Generated from packages/contract/src/command-help.ts and tool-help.ts with pnpm --filter @cairn/contract generate. -->",
    "# Commands", "", "Find Cairn commands and MCP tools and who can use them.", "", "## Commands", "",
    "A command can refuse for other reasons and will say why.", "",
    "| Command | What it does | Who can use it | Machine |", "| --- | --- | --- | --- |", ...table,
    "", "## MCP tools", "", "The \"Who can use it\" column describes who can call each tool. Some sessions list fewer tools.", "",
    "| Tool | What it does | Who can use it | Listed for | Machine |", "| --- | --- | --- | --- | --- |", ...tools,
    "", "## Used by Cairn itself", "", ...internal, ""].join("\n");
}

export function checkCommandReference(actual: string, expected: string): boolean {
  return actual === expected;
}
