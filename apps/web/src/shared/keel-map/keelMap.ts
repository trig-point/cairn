import type { KeelNotReadReason } from "@cairn/contract/tracked-work-page";

import type { DiagramEdge, DiagramNode } from "../diagram/index.tsx";
import { MAP_STYLE, type MapTaskState, type MapTaskWarning, type UnreadTickets } from "./mapStyle.ts";

type MapSection = Readonly<{ id: string; label: string }>;

export type KeelSection = MapSection;
export type KeelSections = Readonly<{ byTask: ReadonlyMap<string, MapSection>; unassigned: MapSection }>;

/** One keel task as the page supplies it. The map plans nothing: state and wave come from the host. */
export type MapTask = Readonly<{
  task: string;
  /** The key of the ticket proven to map to this task or known to be elsewhere; null when none is. */
  ticket: string | null;
  /** The keel's title for the task, which an open task's box names it by. */
  name: string;
  /** Present only on a task the page says has no ticket, never on one whose ticket has not been read yet. */
  title?: string;
  /** Present when the ticket is outside this project: who holds it, and its live state when known. */
  elsewhere?: Readonly<{ owner: string; state: string | null }>;
  dependsOn: readonly string[];
  wave: number;
  /** The task's part of a wave split by free lanes; absent when the wave is whole. */
  part?: string;
  state: MapTaskState;
  /** Present only on an in-flight task that looks stalled. */
  warning?: MapTaskWarning;
  /** The outside event the task waits for; never on a done task. */
  waitsFor?: string;
  /** Present only on a task whose ticket was not read. */
  notRead?: KeelNotReadReason;
  /** The unread or missing tickets this task comes after. */
  afterUnread?: UnreadTickets;
  section: MapSection;
}>;

export type MapInput = Readonly<{
  /** In keel order. */
  tasks: readonly MapTask[];
  /** The task numbers of the longest chain of open work, in order. */
  criticalPath: readonly string[];
}>;

export type KeelMapView =
  | Readonly<{ kind: "folded" }>
  | Readonly<{ kind: "section"; section: string }>
  | Readonly<{ kind: "wave"; wave: number; part?: string }>;

/** What a click on a node does. A task with no ticket has no target, so it does nothing. */
type MapTarget = Readonly<{ kind: "finished" }> | Readonly<{ kind: "section"; section: string }> | Readonly<{ kind: "task"; task: string }>;

export type KeelMap = Readonly<{
  nodes: readonly DiagramNode[];
  edges: readonly DiagramEdge[];
  /** Node ID to its click target. */
  targets: ReadonlyMap<string, MapTarget>;
  /** Task ID to the visible node that draws it. Tray and hidden tasks have no entry. */
  nodeOfTask: ReadonlyMap<string, string>;
  /** In a section or wave view, the tasks inside it with no link anywhere in the keel, in keel order. */
  tray: readonly MapTask[];
  /** The node holding the first critical-path task not done, when the view draws it. */
  focus: string | null;
  /** How many tasks sit in finished groups of the folded view, whether or not they are opened. */
  finished: number;
}>;

/** The ticket's own state, or null when unknown or already said by the task's state. */
export const ticketState = ({ elsewhere, state }: MapTask): string | null =>
  (elsewhere === undefined || elsewhere.state === MAP_STYLE.states[state].label ? null : elsewhere.state);

/** Why the ticket was not read, then the unread or missing tickets before it; empty for most tasks. */
export const unreadNotes = ({ notRead, afterUnread }: MapTask): readonly string[] =>
  [...(notRead === undefined ? [] : [MAP_STYLE.notReadReason(notRead)]), ...(afterUnread === undefined ? [] : [MAP_STYLE.afterUnread(afterUnread)])];

/** Whether the task's own reason already says it waits, so its state label would only repeat it. */
export const reasonSaysWaiting = (task: MapTask): boolean => task.state === "waiting" && (task.waitsFor !== undefined || unreadNotes(task).length > 0);

type Link = Readonly<{ source: string; target: string; critical: boolean }>;

/** The views to choose from: everything folded, then each section, then each wave followed by its parts. */
export function mapViews(input: MapInput): readonly Readonly<{ label: string; view: KeelMapView }>[] {
  const sections = new Map(input.tasks.map((task) => [task.section.id, task.section.label]));
  const waves = [...new Set(input.tasks.map((task) => task.wave))].sort((left, right) => left - right);
  const partsOf = (wave: number) => [...new Set(input.tasks.flatMap((task) => (task.wave === wave && task.part !== undefined ? [task.part] : [])))]
    .sort((left, right) => left.length - right.length || (left < right ? -1 : 1));
  return [
    { label: MAP_STYLE.allViews, view: { kind: "folded" } },
    ...[...sections].map(([section, label]) => ({ label, view: { kind: "section", section } as const })),
    ...waves.flatMap((wave) => [
      { label: MAP_STYLE.waveLabel(wave), view: { kind: "wave", wave } as const },
      ...partsOf(wave).map((part) => ({ label: MAP_STYLE.waveLabel(wave, part), view: { kind: "wave", wave, part } as const })),
    ]),
  ];
}

/** The index of the requested view; a part no longer offered falls back to its wave, then to the folded view. */
export function chooseView(choices: readonly Readonly<{ view: KeelMapView }>[], requested: KeelMapView): number {
  const index = (view: KeelMapView) => choices.findIndex((choice) => JSON.stringify(choice.view) === JSON.stringify(view));
  const exact = index(requested);
  if (exact >= 0 || requested.kind !== "wave" || requested.part === undefined) return Math.max(0, exact);
  return Math.max(0, index({ kind: "wave", wave: requested.wave }));
}

/**
 * Turns the page's keel tasks into one view of the map. Every node's column is its wave. The folded view groups
 * every task by section and wave, with the finished groups in one box unless opened; other views tray unlinked tasks.
 */
export function mapKeel(input: MapInput, view: KeelMapView, finishedOpen = false): KeelMap {
  const tasks = new Map(input.tasks.map((task): [string, MapTask] => [task.task, task]));
  const path = input.criticalPath;
  const onPath = new Set(path.slice(1).map((task, index) => `${path[index]!}->${task}`));
  // A dependency the keel does not hold draws nothing, so one bad row cannot take the page down.
  const links = input.tasks.flatMap((task) => task.dependsOn.filter((dependency) => tasks.has(dependency)).map((dependency): Link =>
    ({ source: dependency, target: task.task, critical: onPath.has(`${dependency}->${task.task}`) })));
  const linked = new Set(links.flatMap((link) => [link.source, link.target]));
  const inView = (task: MapTask): boolean =>
    view.kind === "folded" || (view.kind === "section" ? task.section.id === view.section : task.wave === view.wave && (view.part === undefined || task.part === view.part));
  const folded = view.kind === "folded";
  const drawn = [...input.tasks].sort((left, right) => left.wave - right.wave).filter((task) => (folded || linked.has(task.task)) && inView(task));
  const shape = folded ? foldedShape(drawn, links, tasks, finishedOpen) : { ...taskShape(drawn, links, tasks, view.kind === "wave"), finished: 0 };
  const next = path.find((task) => tasks.get(task)?.state !== "done");
  return { ...shape, tray: folded ? [] : input.tasks.filter((task) => !linked.has(task.task) && inView(task)), focus: next === undefined ? null : shape.nodeOfTask.get(next) ?? null };
}

/** What an open task waits for, from what the page says of it; empty when the page gives no reason. */
function waitReasons(task: MapTask, tasks: ReadonlyMap<string, MapTask>): readonly string[] {
  const unread = new Set(task.afterUnread?.map(({ ticket }) => ticket));
  // The plan holds a task until its whole chain is finished, so the walk goes on through finished dependencies.
  const reached = new Set(task.dependsOn);
  for (const id of reached) if (tasks.get(id)?.state === "done") for (const earlier of tasks.get(id)!.dependsOn) reached.add(earlier);
  const open = [...reached].flatMap((id) => {
    const dependency = tasks.get(id);
    if (dependency === undefined || dependency.state === "done") return [];
    // The unread note already names it, by a ticket key the map may not have.
    const noted = task.afterUnread !== undefined && (dependency.state === "not-read" || dependency.state === "not-found");
    const key = dependency.ticket ?? id;
    return noted || unread.has(key) ? [] : [key];
  });
  return [
    ...(open.length === 0 ? [] : [MAP_STYLE.waitsFor(open.join(", "))]),
    ...(task.waitsFor === undefined ? [] : [MAP_STYLE.waitsFor(task.waitsFor)]),
    ...unreadNotes(task),
  ];
}

/** Breaks a long reason between words, so the box can grow by whole lines instead of cutting it. */
function wrap(text: string): readonly string[] {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length < MAP_STYLE.reasonLineLength) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines.map((line) => `  ${line}`);
}

function foldedShape(drawn: readonly MapTask[], links: readonly Link[], tasks: ReadonlyMap<string, MapTask>, finishedOpen: boolean) {
  const groupId = (task: MapTask): string => `fold:${task.section.id}:${task.wave}`;
  const unfinished = new Set(drawn.filter((task) => task.state !== "done").map(groupId));
  const finished = drawn.filter((task) => !unfinished.has(groupId(task)));
  const finishedId = "fold:finished";
  const foldId = (task: MapTask): string => (finishedOpen || unfinished.has(groupId(task)) ? groupId(task) : finishedId);
  const folds = new Map<string, MapTask[]>();
  for (const task of drawn) folds.set(foldId(task), [...(folds.get(foldId(task)) ?? []), task]);
  const targets = new Map<string, MapTarget>();
  const nodes = [...folds.entries()].map(([id, members]): DiagramNode => {
    // Members are in wave order, so the finished box takes the earliest column and its arrows all point forward.
    const [first] = members as [MapTask];
    if (id === finishedId) {
      targets.set(id, { kind: "finished" });
      const label = MAP_STYLE.finishedBox(members.length);
      return { id, label, ariaLabel: MAP_STYLE.finishedBoxHint(members.length), column: first.wave, kind: "group" };
    }
    const done = members.filter((member) => member.state === "done").length;
    const count = MAP_STYLE.foldCount(done, members.length);
    const unread = (["not-read", "not-found"] as const).flatMap((state) => {
      const { label, tone } = MAP_STYLE.states[state];
      const tasksIn = members.filter((member) => member.state === state).length;
      return tasksIn === 0 ? [] : [{ text: `${tasksIn} ${label.toLowerCase()}`, tone }];
    });
    const open = members.filter((member) => member.state !== "done").map((member) => ({ name: `${member.ticket ?? member.task} ${member.name}`, reasons: waitReasons(member, tasks) }));
    const hidden = open.length - MAP_STYLE.tasksPerBox;
    const lines = [
      ...open.slice(0, MAP_STYLE.tasksPerBox).flatMap(({ name, reasons }) => [name, ...reasons.flatMap(wrap)]),
      ...(hidden > 0 ? [MAP_STYLE.moreTasks(hidden)] : []),
    ];
    // The hover and spoken text name every open task, also those that do not fit.
    const all = open.map(({ name, reasons }) => [name, ...reasons].join(", "));
    targets.set(id, { kind: "section", section: first.section.id });
    const label = `${MAP_STYLE.waveLabel(first.wave)} · ${first.section.label}`;
    return {
      id, label, hover: [label, count, ...unread.map(({ text }) => text), ...all].join("\n"), ariaLabel: [label, count, ...unread.map(({ text }) => text), ...(all.length === 0 ? [] : [`open: ${all.join(", ")}`])].join(", "), column: first.wave, kind: "group",
      ...(lines.length === 0 ? {} : { description: lines.join("\n") }),
      chips: [{ text: count, tone: done === members.length ? MAP_STYLE.states.done.tone : "neutral" }, ...unread],
    };
  });
  const edges = new Map<string, DiagramEdge>();
  for (const link of links) {
    // A link that ends at a finished task holds nothing back now, so it draws no arrow between boxes.
    if (tasks.get(link.target)!.state === "done") continue;
    const source = foldId(tasks.get(link.source)!);
    const target = foldId(tasks.get(link.target)!);
    const id = `${source}->${target}`;
    edges.set(id, { id, source, target, critical: (edges.get(id)?.critical ?? false) || link.critical });
  }
  return { nodes, edges: [...edges.values()], targets, nodeOfTask: new Map(drawn.map((task) => [task.task, foldId(task)])), finished: finished.length };
}

/** Draws each task; in the wave view, its direct dependencies and dependents join it muted. */
function taskShape(drawn: readonly MapTask[], links: readonly Link[], tasks: ReadonlyMap<string, MapTask>, withNeighbors: boolean) {
  const own = new Set(drawn.map((task) => task.task));
  const shown = withNeighbors ? links.filter((link) => own.has(link.source) || own.has(link.target)) : links.filter((link) => own.has(link.source) && own.has(link.target));
  const neighbors = new Set(shown.flatMap((link) => [link.source, link.target]).filter((id) => !own.has(id)));
  const visible = [...tasks.values()].filter((task) => own.has(task.task) || neighbors.has(task.task)).sort((left, right) => left.wave - right.wave);
  const nodeId = (task: string): string => `task:${task}`;
  const state = (task: MapTask) => MAP_STYLE.states[task.state];
  // The owner sits with the key because the card has room for one line of chips.
  const label = (task: MapTask): string => [task.task, task.ticket, task.title, task.elsewhere && `· ${task.elsewhere.owner}`].filter(Boolean).join(" ");
  const nodes = visible.map((task): DiagramNode => ({
    id: nodeId(task.task),
    label: label(task),
    ...(task.title === undefined ? {} : { title: label(task) }),
    ariaLabel: `Task ${task.task}${task.title === undefined ? "" : `, ${task.title}, ${MAP_STYLE.noTicket.toLowerCase()}`}${task.ticket === null ? "" : `, ${task.ticket}`}${task.elsewhere === undefined ? "" : `, ${task.elsewhere.owner}`}, ${state(task).label.toLowerCase()}${ticketState(task) === null ? "" : `, ${ticketState(task)}`}${task.warning === undefined ? "" : `, ${MAP_STYLE.stalled.label.toLowerCase()}: ${MAP_STYLE.stalledReason(task.warning)}`}${task.waitsFor === undefined ? "" : `, ${MAP_STYLE.waitsFor(task.waitsFor)}`}${unreadNotes(task).map((note) => `, ${note}`).join("")}, ${MAP_STYLE.waveLabel(task.wave, task.part).toLowerCase()}`,
    column: task.wave,
    kind: "card",
    chips: [...(reasonSaysWaiting(task) ? [] : [{ text: state(task).label, tone: state(task).tone }]), ...(task.warning === undefined ? [] : [{ text: MAP_STYLE.stalled.label, tone: MAP_STYLE.stalled.tone, title: MAP_STYLE.stalledReason(task.warning) }]), ...(task.part === undefined ? [] : [{ text: MAP_STYLE.waveLabel(task.wave, task.part), tone: "neutral" as const }]),
      ...[ticketState(task)].flatMap((text) => (text === null ? [] : [{ text, tone: "neutral" as const, title: text }])),
      ...unreadNotes(task).map((note) => ({ text: note, tone: "neutral" as const, title: note })),
      // Titled, so the map cuts it before it cuts a chip the card had without it.
      ...(task.title === undefined ? [] : [{ text: MAP_STYLE.noTicket, tone: "neutral" as const, title: MAP_STYLE.noTicket }]),
      // Last, because the map cuts the last chip to the card's width; the full text is its title.
      ...(task.waitsFor === undefined ? [] : [{ text: MAP_STYLE.waitsFor(task.waitsFor), tone: "neutral" as const, title: MAP_STYLE.waitsFor(task.waitsFor) }])],
    ...(neighbors.has(task.task) ? { muted: true } : {}),
  }));
  const edges = shown.map((link): DiagramEdge => ({
    id: `${nodeId(link.source)}->${nodeId(link.target)}`, source: nodeId(link.source), target: nodeId(link.target), critical: link.critical,
  }));
  const targets = new Map(visible.filter((task) => task.ticket !== null).map((task): [string, MapTarget] => [nodeId(task.task), { kind: "task", task: task.task }]));
  return { nodes, edges, targets, nodeOfTask: new Map(visible.map((task) => [task.task, nodeId(task.task)])) };
}
