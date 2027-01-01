import type { FreeLanes, ProjectDetail, TrackedWorkSection } from "@cairn/contract/tracked-work-page";

import { MAP_STYLE } from "../../../shared/keel-map/mapStyle.ts";
import type { MapInput } from "../../../shared/keel-map/keelMap.ts";
import { refKey } from "../issues/issuesModel.ts";
import { ownerName, ticketElsewhere } from "../issuesBottomModel.ts";

/**
 * The map's tasks from the page keel. A ticket key shows where the page proves the mapping and holds the ticket, or says
 * the ticket is elsewhere.
 * Parts show only while the page knows more than 0 lanes are free; absent free lanes read as unknown.
 */
export function mapInputOf(detail: ProjectDetail, freeLanes?: FreeLanes): MapInput | null {
  const { keel } = detail;
  if (keel === null) return null;
  const titles = new Map(keel.sections.map((entry) => [entry.section, entry.title]));
  const members = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member.identifier]));
  const tickets = new Map(detail.taskMapping.map((entry) => [entry.task, members.get(refKey(entry.issueRef)) ?? null]));
  const splitting = freeLanes?.kind === "known" && freeLanes.count > 0;
  return {
    criticalPath: keel.openCriticalPath,
    tasks: keel.tasks.map((task) => {
      const title = titles.get(task.section);
      const elsewhere = ticketElsewhere(task);
      const ticket = elsewhere?.identifier ?? tickets.get(task.task) ?? null;
      return {
        task: task.task,
        ticket,
        // A plan row often starts with its ticket's key, which the map already shows beside the name.
        name: ticket !== null && task.title.startsWith(`${ticket}: `) ? task.title.slice(ticket.length + 2) : task.title,
        ...(task.ticket === null ? { title: task.title } : {}),
        ...(elsewhere === null ? {} : { elsewhere: { owner: ownerName(elsewhere), state: elsewhere.where === "tracked" ? elsewhere.workflowStateName : null } }),
        dependsOn: task.dependsOn,
        wave: task.wave,
        ...(splitting && task.part !== undefined ? { part: task.part } : {}),
        state: task.state,
        releasesDependents: task.releasesDependents,
        ...(task.warning === undefined ? {} : { warning: task.warning }),
        ...(task.waitsFor === undefined ? {} : { waitsFor: task.waitsFor }),
        ...(task.notRead === undefined ? {} : { notRead: task.notRead }),
        ...(task.afterUnread === undefined ? {} : { afterUnread: task.afterUnread }),
        section: { id: String(task.section), label: title === undefined ? MAP_STYLE.untitledSection(task.section) : `${task.section}. ${title}` },
      };
    }),
  };
}

/** Why the Map tab is disabled, or null when the project has a keel to draw. */
export function mapUnavailable(detail: ProjectDetail, notSetUp: ReadonlySet<TrackedWorkSection>): string | null {
  if (detail.keel !== null) return null;
  if (detail.keelLinkUnreadable) return "Keel link is not an OpenSpec change on GitHub";
  if (detail.keelNotMerged !== undefined) return `Keel not merged yet: ${detail.keelNotMerged.changeId}`;
  return notSetUp.has("keel") ? "Keel not set up" : "No keel";
}
