export interface CenterNotFoundProps {
  sessionId: string;
}

export function CenterNotFound({
  sessionId,
}: CenterNotFoundProps): React.JSX.Element {
  return (
    <section
      aria-label="Agent not found"
      className="flex min-h-full min-w-0 items-center justify-center p-5"
    >
      <div className="grid w-full max-w-[35rem] gap-4 p-8">
        <h1 className="m-0 text-step-3 font-semibold tracking-tight text-ink">
          Agent not found.
        </h1>
        <p className="m-0 text-step-1 leading-relaxed text-ink-2">
          No current fleet row exists for session {sessionId}.
        </p>
        <p className="m-0 text-step--1 text-ink-3">
          Go back to the fleet to choose a current agent.
        </p>
      </div>
    </section>
  );
}
