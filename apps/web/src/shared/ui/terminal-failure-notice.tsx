import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export type TerminalConnectionFailure = Readonly<{ line: string; details: string }>;

export function TerminalFailureNotice({ failure, wrap }: Readonly<{ failure: TerminalConnectionFailure; wrap?: boolean }>): React.JSX.Element {
  return (
    <span className="min-w-0 text-caution" role="alert">
      <Popover>
        <PopoverTrigger className={`max-w-full cursor-pointer underline decoration-dotted underline-offset-2 pointer-coarse:min-h-[44px] ${wrap === true ? "whitespace-normal wrap-break-word text-start" : "truncate"}`}>
          {failure.line}
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Terminal error details"
          className="max-h-[80dvh] w-auto max-w-[min(24rem,90vw)] overflow-auto whitespace-normal wrap-break-word p-2 text-step--1">
          <p className="mb-1 font-medium">{failure.line}</p>
          <p>{failure.details}</p>
        </PopoverContent>
      </Popover>
    </span>
  );
}
