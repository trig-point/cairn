import { AsyncLocalStorage } from "node:async_hooks";
import { test as nodeTest, type TestContext, type TestOptions } from "node:test";
import { withNativeFileHelper, withSharedPowerShell } from "@cairn/host-service";

const finished = Promise.withResolvers<void>();
const ready = Promise.withResolvers<ReturnType<typeof AsyncLocalStorage.snapshot>>();
// Awaited top-level tests can finish before the next test is registered.
const closed = withSharedPowerShell(() => {
  ready.resolve(AsyncLocalStorage.snapshot());
  return finished.promise;
});
const inPowerShell = await ready.promise;
const registered: Promise<void>[] = [];
type TestBody = (context: TestContext) => void | Promise<void>;

export function test(name: string, ...args: [TestBody] | [TestOptions, TestBody]): Promise<void> {
  const [options, run] = args.length === 1 ? [{}, args[0]] as const : args;
  const result = nodeTest(name, options, context => inPowerShell(() => withNativeFileHelper(async () => run(context))));
  registered.push(result);
  return result;
}

export async function finishTests(): Promise<void> {
  try { await Promise.all(registered); }
  finally { finished.resolve(); await closed; }
}
