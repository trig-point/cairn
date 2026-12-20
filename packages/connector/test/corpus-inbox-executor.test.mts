import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionExecutorOptions,
} from "../src/actions/executor.ts";
import { canonicalCorpusInbox } from "../src/corpus/canonical-inbox.ts";
import type { CorpusInboxPort } from "../src/corpus/inbox-port.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";

const NODE_ID = "node-canonical";
const BUDGET_MS = 5_000;
const STAGED = "_inbox/_global/personal/proj/new-doc.md";

type InboxRequest = Extract<ConnectorActionRequestFrame, { action: "corpus.inbox" | "corpus.promote" | "corpus.discard" }>;

const inboxRequests: readonly Readonly<{ action: InboxRequest["action"]; payload: InboxRequest["payload"] }>[] = [
  { action: "corpus.inbox", payload: {} },
  { action: "corpus.promote", payload: { stagedRelativePath: STAGED, allowWipe: false } },
  { action: "corpus.discard", payload: { stagedRelativePath: STAGED } },
];

class RecordingLink implements ActionControlLink {
  public readonly replies: ConnectorActionReplyFrame[] = [];
  public readonly wireReplies: unknown[] = [];
  readonly #waiters: Array<() => void> = [];

  public send(text: string): void {
    this.wireReplies.push(JSON.parse(text) as unknown);
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") {
      this.replies.push(frame);
      this.#waiters.splice(0).forEach((wake) => wake());
    }
  }

  public async reply(requestId: string): Promise<ConnectorActionReplyFrame> {
    return await awaitWithDeadline((async () => {
      for (;;) {
        const found = this.replies.find((reply) => reply.requestId === requestId);
        if (found !== undefined) {
          return found;
        }
        await new Promise<void>((wake) => this.#waiters.push(wake));
      }
    })(), `reply to ${requestId}`, 5_000);
  }
}

/** Answers every call with its fixed result and records what it was asked, in order. */
function recordingInbox(calls: string[]): CorpusInboxPort {
  return {
    list: () => {
      calls.push("list");
      return Promise.resolve({ outcome: "listed", entries: [] });
    },
    promote: (payload) => {
      calls.push(`promote ${payload.stagedRelativePath}`);
      return Promise.resolve({
        outcome: "promoted",
        promoted: { stagedRelativePath: payload.stagedRelativePath, promotesTo: "_global/personal/proj/new-doc.md", stagedCleanupFailed: false, lockReleaseFailed: false },
      });
    },
    discard: (payload) => {
      calls.push(`discard ${payload.stagedRelativePath}`);
      return Promise.resolve({ outcome: "discarded", stagedRelativePath: payload.stagedRelativePath });
    },
  };
}

function executorWith(link: ActionControlLink, options: Partial<ActionExecutorOptions> = {}): ActionExecutor {
  return new ActionExecutor({
    nodeId: NODE_ID,
    client: { request: () => Promise.reject(new Error("an inbox action must never reach the daemon")) },
    maxBudgetMilliseconds: BUDGET_MS,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    ...options,
  });
}

function request(
  entry: (typeof inboxRequests)[number],
  requestId: string,
  budgetMs = BUDGET_MS,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs,
    fence: 3,
    daemonGeneration: 1,
    ...entry,
  } as ConnectorActionRequestFrame;
}

void test("a connector offers the three inbox actions only when it has an inbox", () => {
  const link = new RecordingLink();
  const inboxActions = ["corpus.inbox", "corpus.promote", "corpus.discard"];
  assert.deepEqual(executorWith(link).advertisedActions().filter((action) => inboxActions.includes(action)), []);
  assert.deepEqual(
    executorWith(link, { corpusInbox: recordingInbox([]) })
      .advertisedActions()
      .filter((action) => inboxActions.includes(action)),
    inboxActions,
  );
});

void test("a publisher on a node the config does not name canonical offers no inbox actions", async () => {
  const inboxActions = ["corpus.inbox", "corpus.promote", "corpus.discard"];
  const offered = async (canonicalNodeId: string | undefined, nodeId: string): Promise<string[]> => {
    const corpusInbox = await canonicalCorpusInbox(canonicalNodeId, nodeId, () => Promise.resolve(recordingInbox([])));
    const executor = executorWith(new RecordingLink(), corpusInbox === undefined ? {} : { corpusInbox });
    return executor.advertisedActions().filter((action) => inboxActions.includes(action));
  };
  assert.deepEqual(await offered("node-b", "node-a"), []);
  assert.deepEqual(await offered(undefined, "node-a"), []);
  assert.deepEqual(await offered("node-a", "node-a"), inboxActions);
});

void test("an inbox action reaching a connector with no inbox is refused unsupported-action", async () => {
  for (const entry of inboxRequests) {
    const link = new RecordingLink();
    executorWith(link).receive(request(entry, entry.action), link);
    const reply = await link.reply(entry.action);
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, { code: "unsupported-action" }, entry.action);
  }
});

void test("each inbox action is admitted by the fence before the port runs, and its answer crosses ok", async () => {
  for (const entry of inboxRequests) {
    const link = new RecordingLink();
    const order: string[] = [];
    executorWith(link, {
      corpusInbox: recordingInbox(order),
      fence: {
        admit: () => {
          order.push("admit");
          return { kind: "ok", sidecarIncarnation: "incarnation-1" };
        },
        outstandingChanged: () => undefined,
      },
    }).receive(request(entry, entry.action), link);
    const reply = await link.reply(entry.action);
    assert.equal(reply.action === entry.action && reply.outcome, "ok", entry.action);
    assert.equal(order[0], "admit", entry.action);
    assert.equal(order.length, 2, entry.action);
  }
});

void test("a fence that refuses admission stops each inbox action before the port runs", async () => {
  for (const entry of inboxRequests) {
    const link = new RecordingLink();
    const calls: string[] = [];
    executorWith(link, {
      corpusInbox: recordingInbox(calls),
      fence: { admit: () => ({ kind: "stale-fence" }), outstandingChanged: () => undefined },
    }).receive(request(entry, entry.action), link);
    const reply = await link.reply(entry.action);
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, { code: "stale-fence" }, entry.action);
    assert.deepEqual(calls, [], entry.action);
  }
});

void test("a port that throws after it was started settles unknown, never as refused", async () => {
  for (const entry of inboxRequests) {
    const link = new RecordingLink();
    const failing = (): Promise<never> => Promise.reject(new Error("the inbox entry threw"));
    executorWith(link, {
      corpusInbox: { list: failing, promote: failing, discard: failing },
    }).receive(request(entry, entry.action), link);
    assert.equal((await link.reply(entry.action)).outcome, "unknown", entry.action);
  }
});

void test("a stale fence stops a policy save before the port runs", async () => {
  const link = new RecordingLink();
  const unexpected = () => { throw new Error("the policy service ran under a stale fence"); };
  executorWith(link, {
    corpusApproval: { read: unexpected, save: unexpected },
    fence: { admit: () => ({ kind: "stale-fence" }), outstandingChanged: () => undefined },
  }).receive({
    ...request(inboxRequests[0]!, "stale-approval"),
    action: "corpus.approval.save",
    payload: { rootId: "root", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8", approvalRequired: false },
  }, link);
  const reply = await link.reply("stale-approval");
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, { code: "stale-fence" });
});

void test("policy saves use only a current verified operator assertion", async () => {
  const link = new RecordingLink();
  const verifiedEmail = "verified@cairn.invalid";
  const operator = { email: verifiedEmail, type: "app", exp: 4_102_444_800 };
  const observed: string[] = [];
  const executor = executorWith(link, {
    corpusApprovalVerifier: (assertion) => Promise.resolve(assertion === "expired" ? { ...operator, exp: 0 }
      : assertion === "service" ? { ...operator, common_name: "service" }
        : assertion === "operator" ? operator : undefined),
    corpusApproval: {
      read: () => Promise.reject(new Error("unexpected policy read")),
      save: (payload) => {
        observed.push(payload.accessIdentity);
        return Promise.resolve({ outcome: "state", approvalRequired: false, rootId: payload.rootId });
      },
    },
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged: () => undefined },
  });
  for (const [requestId, assertion, expected] of [
    ["missing", undefined, "refused"], ["expired", "expired", "refused"],
    ["service", "service", "refused"], ["operator", "operator", "ok"],
  ] as const) {
    executor.receive({
      ...request(inboxRequests[0]!, requestId), action: "corpus.approval.save",
      payload: { rootId: "root", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8", approvalRequired: false,
        ...(assertion === undefined ? {} : { accessAssertion: assertion }) },
    }, link);
    assert.equal((await link.reply(requestId)).outcome, expected, requestId);
  }
  assert.deepEqual(observed, [verifiedEmail]);
});
