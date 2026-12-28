/** Why a start's ticket is refused for its team. A resume carries its ticket unchecked. */
export async function ticketTeamRefusal(ticket: string, resumeSessionId: string | undefined,
  lacksTeam: (teamKey: string) => Promise<boolean>): Promise<string | undefined> {
  if (resumeSessionId !== undefined) return undefined;
  const team = ticket.slice(0, ticket.lastIndexOf("-"));
  return await lacksTeam(team) ? `No connected Linear workspace has the team ${team}` : undefined;
}
