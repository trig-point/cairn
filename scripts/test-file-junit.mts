import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { junit, type TestEvent } from "node:test/reporters";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** The folder under RUNNER_TEMP whose reports CI saves for Mergify's Test Engine. */
export const TEST_REPORTS_DIRECTORY = "test-reports";
export const TEST_REPORT_OPTIONS = [`--test-reporter=${import.meta.url}`, "--test-reporter-destination=stdout"] as const;

export const repositoryPath = (path: string): string => relative(repositoryRoot, path).replaceAll("\\", "/");

/** Adds the report to a run's own reporters. Node drops its default reporter once one is named, so that one is named too. */
export function withTestReport(options: readonly string[], terminal = process.stdout.isTTY): string[] {
  const named = (option: string) => options.some((candidate) => candidate === option || candidate.startsWith(`${option}=`));
  const own = named("--test-reporter") ? [] : [`--test-reporter=${terminal ? "spec" : "tap"}`];
  const destination = named("--test-reporter-destination") ? [] : ["--test-reporter-destination=stdout"];
  return [...options, ...own, ...destination, ...TEST_REPORT_OPTIONS];
}

/** Node has no JUnit classname for a test file, so include the file and groups in the title. */
async function* named(source: AsyncIterable<TestEvent>): AsyncGenerator<TestEvent, void> {
  const above: string[] = [];
  for await (const event of source) {
    if (event.type !== "test:start" && event.type !== "test:pass" && event.type !== "test:fail") continue;
    const { file, name, nesting } = event.data;
    if (event.type === "test:start") above.splice(nesting, Infinity, name);
    const crashed = file !== undefined && resolve(name) === resolve(file);
    const title = crashed ? "the whole file" : [...above.slice(0, nesting), name].join(" > ");
    yield { ...event, data: { ...event.data, name: file === undefined ? title : `${repositoryPath(file)}: ${title}` } } as TestEvent;
  }
}

/** Never throws, since a report must not change a test result; returns a line to print when it could not be written. */
function writeReport(runnerTemp: string, text: string): string {
  const directory = join(runnerTemp, TEST_REPORTS_DIRECTORY);
  const report = join(directory, `node-${randomUUID()}.xml`);
  const temporary = `${report}.tmp`;
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(temporary, text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ""), { flag: "wx" });
    renameSync(temporary, report);
    return "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      return `TEST_REPORT_UNAVAILABLE ${message}; cleanup failed: ${String(cleanupError)}\n`;
    }
    return `TEST_REPORT_UNAVAILABLE ${message}\n`;
  }
}

/**
 * Publishes the report once Node ends its reporter. A stopped run can still omit tests.
 * @public Node loads it by its path, from TEST_REPORT_OPTIONS.
 */
export default async function* testReport(source: AsyncIterable<TestEvent>): AsyncGenerator<string, void> {
  const parts: string[] = [];
  for await (const part of junit(named(source) as Parameters<typeof junit>[0])) parts.push(part);
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp === undefined) return;
  // Test Engine refuses a report whose tests are in no suite, and one refused report loses the whole upload.
  yield writeReport(runnerTemp, parts.join("").replace("<testsuites>", '<testsuites><testsuite name="node">').replace(/<\/testsuites>\s*$/u, "</testsuite></testsuites>\n"));
}
