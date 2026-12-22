import { AgentMarkdown } from "@cairn/chat-view/AgentMarkdown";
import { useGlossarySource } from "@cairn/chat-view/GlossaryPopover";
import { useTicketFactsSource } from "@cairn/chat-view/TicketLink";
import { useLinearTeamKeys } from "../linear-team-keys.ts";

/** An ask's or an answer's text, with the links and hovers it has in Chat View. */
export function OperatorText({ text, githubRepo }: { text: string; githubRepo: string | undefined }): React.JSX.Element {
  return <AgentMarkdown text={text} githubRepo={githubRepo} teamKeys={useLinearTeamKeys()} glossary={useGlossarySource()} ticketFacts={useTicketFactsSource()} />;
}
