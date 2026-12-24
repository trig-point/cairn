// Fixture pieces that the seat launcher and subscription judge tests both use.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";


function claudeProbeFixture(drift: string, wrongVersion: string, authMethod: string, loggedIn = "true", provider = '"firstParty"', version = "2.1.330") {
  return `if (options[0] === "--version") {
    console.log(${drift} ? "${wrongVersion} (Claude Code)" : "${version} (Claude Code)");
    process.exit(0);
  }
  if (options[0] === "auth") {
    emit({loggedIn:${loggedIn}, authMethod:${authMethod}, apiProvider:${provider}});
    process.exit(0);
  }`;
}

interface TraceRow { args: string[]; input: string; cwd: string; env: Record<string, string> }

/** Fixture children rename each finished record into the trace directory; dot files are records still being written. */
function traceRecords(directory: string): string[] {
  return readdirSync(directory).filter(name => !name.startsWith(".")).sort().map(name => join(directory, name));
}

function traceText(directory: string): string {
  return traceRecords(directory).map(path => readFileSync(path, "utf8")).join("");
}

function readTraceRows(directory: string): TraceRow[] {
  return traceRecords(directory).flatMap(path => {
    const lines = readFileSync(path, "utf8").split("\n");
    if (lines.at(-1) !== "") throw new Error(`Trace ${path} line ${lines.length} is incomplete`);
    return lines.slice(0, -1).map((line, index) => {
      try { return JSON.parse(line) as TraceRow; }
      catch (error) { throw new Error(`Trace ${path} line ${index + 1} is not valid JSON`, { cause: error }); }
    });
  });
}

export { claudeProbeFixture, traceRecords, traceText, readTraceRows };
export type { TraceRow };
