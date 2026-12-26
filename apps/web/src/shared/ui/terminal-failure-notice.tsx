import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export type TerminalConnectionFailure = Readonly<{ line: string; details: string }>;

export function TerminalFailureNotice({ failure }: Readonly<{ failure: TerminalConnectionFailure }>): React.JSX.Element {
  return (
    <span className="min-w-0 text-caution" role="alert">
      <Popover>
        <PopoverTrigger className="max-w-full cursor-pointer truncate underline decoration-dotted underline-offset-2">
          {failure.line}
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Terminal error details"
          className="max-h-[80dvh] w-auto max-w-[min(24rem,90vw)] overflow-auto whitespace-normal wrap-break-word p-2 text-step--1">
          {failure.details}
        </PopoverContent>
      </Popover>
    </span>
  );
}
