import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { OPERATOR_ANSWERS_PATH, type OperatorAnswer } from "@cairn/contract";
import { Button } from "../../shared/ui/button.tsx";
import { AgentMarkdown } from "../../features/chat/AgentMarkdown.tsx";
import { ASK_POLL_MILLISECONDS, askQueryKey, useAskSession } from "../operator-asks.tsx";
import { AskPage } from "./OperatorAsksPage.tsx";
import { useLinearTeamKeys } from "../linear-team-keys.ts";
import { easternTime } from "../../shared/easternTime.ts";

const detailPath = `${OPERATOR_ANSWERS_PATH}/$answerId` as const;

function AnswerMetadata({ answer }: { answer: Pick<OperatorAnswer, "crew" | "machine" | "createdAt" | "question"> }): React.JSX.Element {
  return <>
    <p className="m-0 break-words text-ink-2">
      {answer.crew} ({answer.machine}) · <time dateTime={answer.createdAt}>{easternTime.format(new Date(answer.createdAt))} ET</time>
    </p>
    <p className="m-0 whitespace-pre-wrap break-words"><strong>Question</strong><br />{answer.question}</p>
  </>;
}

export function OperatorAnswersPage(): React.JSX.Element {
  const { client, connection } = useAskSession();
  const [offset, setOffset] = useState(0);
  const list = useQuery({
    queryKey: [...askQueryKey(connection), "answers", offset], enabled: connection !== 0 && client !== undefined, retry: false,
    refetchInterval: offset === 0 ? ASK_POLL_MILLISECONDS : false,
    queryFn: async () => {
      const result = await client?.request({ action: "list-answers", offset });
      if (result?.kind !== "answers") throw new Error("Answer list unavailable");
      return result;
    },
  });
  return <AskPage title="Operator answers">
    {connection === 0 ? <p role="status">Operator answers unavailable</p> : list.isError ? <p role="alert">{list.error.message}</p>
      : list.data === undefined ? <p role="status">Loading answers</p> : <>
        {list.data.answers.length === 0 && <p>No answers yet</p>}
        <ul className="m-0 grid list-none gap-3 p-0">
          {list.data.answers.map(answer => <li className="min-w-0 rounded border border-border p-4" key={answer.id} data-operator-answer={answer.readAt === null ? "new" : "read"}>
            <Link className="break-words font-semibold underline" to={detailPath} params={{ answerId: answer.id }}>{answer.title}</Link>
            {answer.readAt === null && <span className="ml-2 font-semibold text-needs-human">New</span>}
            <AnswerMetadata answer={answer} />
          </li>)}
        </ul>
      </>}
    <div className="flex gap-2">
      {offset > 0 && <Button variant="outline" onClick={() => setOffset(0)}>Back to first page</Button>}
      {list.data?.nextOffset != null && <Button variant="outline" onClick={() => setOffset(list.data?.nextOffset ?? 0)}>Next page</Button>}
    </div>
  </AskPage>;
}

export function OperatorAnswerDetailPage(): React.JSX.Element {
  const { answerId } = useParams({ from: "/_authenticated/operator-answers/$answerId" });
  const { client, connection } = useAskSession();
  const queryClient = useQueryClient();
  const teamKeys = useLinearTeamKeys();
  const detail = useQuery({
    queryKey: [...askQueryKey(connection), "answer", answerId], enabled: connection !== 0 && client !== undefined, retry: false,
    queryFn: async () => {
      const result = await client?.request({ action: "open-answer", id: answerId });
      if (result?.kind !== "answer") throw new Error("Answer unavailable");
      // Opening marks the answer read, so the indicator's count and the list are stale.
      void queryClient.invalidateQueries({ queryKey: [...askQueryKey(connection), "list"] });
      void queryClient.invalidateQueries({ queryKey: [...askQueryKey(connection), "answers"] });
      return result;
    },
  });
  const answer = detail.data?.answer;
  return <AskPage back={OPERATOR_ANSWERS_PATH} title={answer?.title ?? "Operator answer"}>
    {connection === 0 ? <p role="status">Operator answers unavailable</p> : detail.isError ? <p role="alert">{detail.error.message}</p>
      : answer === undefined ? <p role="status">Loading answer</p> : <>
        <AnswerMetadata answer={answer} />
        <AgentMarkdown teamKeys={teamKeys} text={answer.body} />
      </>}
  </AskPage>;
}
