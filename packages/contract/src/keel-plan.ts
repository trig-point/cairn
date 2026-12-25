import type { ProjectDetail } from "./tracked-work-page.ts";
import type { TicketClass, WorkflowCategory } from "./tracked-work.ts";

/**
 * `unknown` means the task's state could not be read: membership was unavailable or its ticket is
 * not a member. It is never ready and never finished.
 */
type KeelTaskState = "finished" | "open" | "unknown";

/** One present member from a complete, current membership read. */
export type KeelMember = Readonly<{ identifier: string; category: WorkflowCategory }>;

/** `waitsFor` is an outside event in words; an open task that has one is never ready. */
type KeelPlanInput = Readonly<{ task: string; checked: boolean; ticket: string | null; dependsOn: readonly string[]; waitsFor?: string | undefined }>;

type KeelPathStep = Readonly<{ task: string; state: KeelTaskState }>;

export type KeelPlan = Readonly<{
  /** In file order. Wave 1 has no prerequisites; each later wave is one past its deepest prerequisite. */
  tasks: readonly Readonly<{ task: string; wave: number; state: KeelTaskState }>[];
  criticalPath: readonly KeelPathStep[];
  /** The longest chain among tasks that are not finished, using only edges between them. */
  openCriticalPath: readonly KeelPathStep[];
  /** Open tasks that wait for no outside event and whose whole prerequisite chain is finished, in file order. */
  ready: readonly string[];
}>;

/**
 * Plans a validated, acyclic task list. Local membership takes precedence over resolved tickets from other projects,
 * which can still decide a task's state while local membership is unread. Waves come from dependencies alone.
 */
export function planKeel(tasks: readonly KeelPlanInput[], members: readonly KeelMember[] | null, resolved: readonly KeelMember[] = []): KeelPlan {
  const categories = new Map((members ?? []).map(({ identifier, category }) => [identifier.toUpperCase(), category]));
  const elsewhere = new Map(resolved.map(({ identifier, category }) => [identifier.toUpperCase(), category]));
  const states = new Map(tasks.map((task) => [task.task, stateOf(task, categories, elsewhere)]));
  const edges = new Map(tasks.map((task) => [task.task, task.dependsOn]));
  const ids = tasks.map((task) => task.task);
  const held = new Set(tasks.filter((task) => task.waitsFor !== undefined).map((task) => task.task));
  const waves = chainDepths(ids, edges);
  const unfinished = ids.filter((id) => states.get(id) !== "finished");
  const unfinishedSet = new Set(unfinished);
  const openEdges = new Map(unfinished.map((id) => [id, edges.get(id)!.filter((dependency) => unfinishedSet.has(dependency))]));
  const chainFinished = finishedChains(ids, edges, states);
  const step = (id: string): KeelPathStep => ({ task: id, state: states.get(id)! });
  return {
    tasks: ids.map((id) => ({ task: id, wave: waves.get(id)!, state: states.get(id)! })),
    criticalPath: longestChain(ids, edges, waves).map(step),
    openCriticalPath: longestChain(unfinished, openEdges, chainDepths(unfinished, openEdges)).map(step),
    ready: ids.filter((id) => states.get(id) === "open" && !held.has(id) && edges.get(id)!.every((dependency) => chainFinished.get(dependency))),
  };
}

function stateOf(task: KeelPlanInput, categories: ReadonlyMap<string, WorkflowCategory>, elsewhere: ReadonlyMap<string, WorkflowCategory>): KeelTaskState {
  if (task.ticket === null) return task.checked ? "finished" : "open";
  const key = task.ticket.toUpperCase();
  const category = categories.get(key) ?? elsewhere.get(key);
  if (category === undefined) return "unknown";
  return category === "completed" || category === "canceled" ? "finished" : "open";
}

/** A task's chain is finished only when it and every task it transitively depends on are finished. */
function finishedChains(ids: readonly string[], edges: ReadonlyMap<string, readonly string[]>, states: ReadonlyMap<string, KeelTaskState>): Map<string, boolean> {
  const finished = new Map<string, boolean>();
  walkDependenciesFirst(ids, edges, (id) => {
    finished.set(id, states.get(id) === "finished" && edges.get(id)!.every((dependency) => finished.get(dependency)));
  });
  return finished;
}

function chainDepths(ids: readonly string[], edges: ReadonlyMap<string, readonly string[]>): Map<string, number> {
  const depths = new Map<string, number>();
  walkDependenciesFirst(ids, edges, (id) => {
    let deepest = 0;
    for (const dependency of edges.get(id)!) deepest = Math.max(deepest, depths.get(dependency)!);
    depths.set(id, deepest + 1);
  });
  return depths;
}

/**
 * Calls `finish` once per task reachable from `ids`, after every task it depends on, without
 * recursion. Returns the first cycle met as a path that starts and ends on the same task, or null.
 */
export function walkDependenciesFirst(ids: readonly string[], edges: ReadonlyMap<string, readonly string[]>, finish: (id: string) => void): string[] | null {
  const finished = new Set<string>();
  const onPath = new Set<string>();
  const stack: { id: string; next: number }[] = [];
  for (const root of ids) {
    if (finished.has(root)) continue;
    stack.push({ id: root, next: 0 });
    onPath.add(root);
    for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
      const dependencies = edges.get(top.id)!;
      if (top.next === dependencies.length) {
        stack.pop();
        onPath.delete(top.id);
        finished.add(top.id);
        finish(top.id);
        continue;
      }
      const dependency = dependencies[top.next]!;
      top.next += 1;
      if (onPath.has(dependency)) {
        const path = stack.map((frame) => frame.id);
        return [...path.slice(path.indexOf(dependency)), dependency];
      }
      if (!finished.has(dependency)) {
        stack.push({ id: dependency, next: 0 });
        onPath.add(dependency);
      }
    }
  }
  return null;
}

/** Every task that `task` depends on, directly or not, in plan order with each one after its own dependencies. */
export function earlierTasks<Task extends Pick<KeelPlanInput, "task" | "dependsOn">>(tasks: readonly Task[], task: string): Task[] {
  const edges = new Map(tasks.map((entry) => [entry.task, entry.dependsOn]));
  const byId = new Map(tasks.map((entry) => [entry.task, entry]));
  const chain = new Set<string>();
  walkDependenciesFirst([task], edges, (id) => chain.add(id));
  chain.delete(task);
  const ordered: Task[] = [];
  // Only the chain's own rows start a walk: another row would pull its dependencies ahead of their place in the plan.
  walkDependenciesFirst([...edges.keys()].filter((id) => chain.has(id)), edges, (id) => { ordered.push(byId.get(id)!); });
  return ordered;
}

/** Walks back from the deepest task; ties go to the lowest task ID so the path is stable. */
function longestChain(ids: readonly string[], edges: ReadonlyMap<string, readonly string[]>, depths: ReadonlyMap<string, number>): string[] {
  const lowestDeepest = (candidates: readonly string[]): string | undefined => [...candidates].sort((left, right) =>
    depths.get(right)! - depths.get(left)! || compareTaskIds(left, right))[0];
  const chain: string[] = [];
  for (let current = lowestDeepest(ids); current !== undefined; current = lowestDeepest(edges.get(current)!)) {
    chain.unshift(current);
  }
  return chain;
}

/** Orders segment by segment: numeric part, then letter suffix, so 3.2 < 3.2c < 3.2c-i < 3.10. */
function compareTaskIds(left: string, right: string): number {
  const leftParts = left.split(/[.-]/u);
  const rightParts = right.split(/[.-]/u);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined || rightPart === undefined) return leftPart === undefined ? -1 : 1;
    const numeric = (Number.parseInt(leftPart, 10) || 0) - (Number.parseInt(rightPart, 10) || 0);
    if (numeric !== 0) return numeric;
    const suffix = leftPart.replace(/^\d+/u, "").localeCompare(rightPart.replace(/^\d+/u, ""));
    if (suffix !== 0) return suffix;
  }
  return 0;
}

type OrderTask = Readonly<{ task: string; dependsOn: readonly string[]; complexity: string | null; finished: boolean }>;
/** `listed` when the plan's `next` list names the task, else the length of the longest chain of unfinished tasks behind it. */
export type NextWhy = "listed" | number;
const CLASS_RANK: ReadonlyMap<string | null, number> = new Map<TicketClass, number>([["judgment", 0], ["standard", 1], ["mechanical", 2]]);

/** The candidates in the order to start them: the `next` list, then the longest chain behind, then the larger class, then plan order. */
export function orderReadyTasks(tasks: readonly OrderTask[], candidates: ReadonlySet<string>, next: readonly string[]): readonly Readonly<{ task: string; why: NextWhy }>[] {
  const open = tasks.filter((entry) => !entry.finished);
  const behind = new Map(open.map((entry): [string, string[]] => [entry.task, []]));
  for (const entry of open) for (const dependency of entry.dependsOn) behind.get(dependency)?.push(entry.task);
  const depths = chainDepths([...behind.keys()], behind);
  const listed = new Map(next.map((task, index) => [task, index]));
  const waiting = (entry: OrderTask) => (depths.get(entry.task) ?? 1) - 1;
  const rank = (entry: OrderTask) => CLASS_RANK.get(entry.complexity) ?? CLASS_RANK.size;
  return tasks.filter((entry) => candidates.has(entry.task))
    .sort((left, right) => (listed.get(left.task) ?? next.length) - (listed.get(right.task) ?? next.length) || waiting(right) - waiting(left) || rank(left) - rank(right))
    .map((entry) => ({ task: entry.task, why: listed.has(entry.task) ? "listed" : waiting(entry) }));
}

type PageTask = NonNullable<ProjectDetail["keel"]>["tasks"][number];
type PartInput = Readonly<{ task: string; wave: number; state: PageTask["state"]; dependsOn: readonly string[]; waitsFor?: string | undefined }>;

/**
 * Splits each wave whose unstarted (ready or waiting) tasks outnumber `freeLanes` into parts of at most that many, and
 * returns each split task's part letter. Blockers of the next wave go first, then ready before waiting, then file order.
 * A task that waits for an outside event takes no lane, so it gets no part, but what it depends on still counts as a blocker.
 * An unknown, zero or non-integer count, or a wave that fits, gets no parts. `freeLanes` is admission headroom for
 * planning: each start still goes through placement.
 */
export function splitWaves(tasks: readonly PartInput[], freeLanes: number | null): ReadonlyMap<string, string> {
  const parts = new Map<string, string>();
  if (freeLanes === null || !Number.isSafeInteger(freeLanes) || freeLanes <= 0) return parts;
  const waveOf = new Map(tasks.map((entry) => [entry.task, entry.wave]));
  const blockers = new Set(tasks.flatMap((entry) => entry.dependsOn.filter((dependency) => waveOf.get(dependency) === entry.wave - 1)));
  const unstarted = new Map<number, PartInput[]>();
  for (const entry of tasks) {
    if (entry.state === "ready" || (entry.state === "waiting" && entry.waitsFor === undefined)) unstarted.set(entry.wave, [...(unstarted.get(entry.wave) ?? []), entry]);
  }
  const rank = (entry: PartInput) => (blockers.has(entry.task) ? 0 : 2) + (entry.state === "ready" ? 0 : 1);
  for (const wave of unstarted.values()) {
    if (wave.length <= freeLanes) continue;
    // Array.prototype.sort is stable, so equal ranks keep file order.
    [...wave].sort((left, right) => rank(left) - rank(right)).forEach((entry, index) => parts.set(entry.task, partLetters(Math.floor(index / freeLanes))));
  }
  return parts;
}

/** 0 is A, 25 is Z, 26 is AA, 52 is BA: bijective base 26. */
function partLetters(index: number): string {
  let letters = "";
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return letters;
}
