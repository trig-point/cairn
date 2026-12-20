import { useEffect, useState } from "react";

import type { LiveFleetSource } from "../../shared/fleet/liveSource.ts";
import { Button } from "../../shared/ui/button.tsx";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from "../../shared/ui/dialog.tsx";

export function JoinDialog({ source, answerJoin }: {
  source: LiveFleetSource;
  answerJoin: (joinRequestId: string, decision: "approve" | "deny") => boolean;
}): React.JSX.Element {
  const [snapshot, setSnapshot] = useState(() => source.snapshot());
  useEffect(() => {
    const unsubscribe = source.subscribe(setSnapshot);
    setSnapshot(source.snapshot());
    return unsubscribe;
  }, [source]);
  const notices = snapshot.joinAnswers?.notices ?? [];
  const request = snapshot.joinRequests?.requests.find((candidate) =>
    !notices.some((notice) => notice.joinRequestId === candidate.requestId));
  const sending = request !== undefined && snapshot.joinAnswers?.sending.includes(request.requestId) === true;
  return <>
    {request !== undefined && <Dialog open>
      <DialogContent showCloseButton={false} onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}>
        <DialogTitle>{request.machineName} wants to join</DialogTitle>
        <DialogDescription>{request.os}</DialogDescription>
        <p className="font-mono text-lg">{request.comparisonValue}</p>
        <DialogFooter>
          {sending && <p role="status">Sending</p>}
          <Button disabled={sending} variant="outline" onClick={() => answerJoin(request.requestId, "deny")}>Deny</Button>
          <Button disabled={sending} onClick={() => answerJoin(request.requestId, "approve")}>Approve</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
    {notices.length > 0 && <div className="fixed right-4 bottom-4 z-50 grid gap-2" aria-live="polite">
      {notices.map((notice) => <div key={notice.joinRequestId} className="flex items-center gap-4 rounded border bg-background p-4 shadow">
        <span role="status">{notice.text}</span>
        <Button variant="outline" onClick={() => source.dismissJoinNotice(notice.joinRequestId)}>Dismiss</Button>
      </div>)}
    </div>}
  </>;
}
