import { useMutation } from "@tanstack/react-query";
import type { TerminalFrameProps } from "../../features/terminal/index.ts";
import { useTerminalClient } from "../../shared/fleet/terminals.ts";
import { Button } from "../../shared/ui/button.tsx";

export const SIGN_IN_AGAIN = "Sign in again";

export const QUIET_BUTTON = "button-quiet pointer-coarse:min-h-[44px]";

/** Closes the terminal that a command runs in, which ends the command. */
export function CloseTerminal({ terminalId, onSettled, quiet = false }: { terminalId: string; onSettled?: () => Promise<void>; quiet?: boolean }): React.JSX.Element | null {
  const terminals = useTerminalClient();
  // "always": a click held for the network would act later, with no click at that moment.
  const close = useMutation({ networkMode: "always", mutationFn: async () => await terminals?.close(terminalId) ?? null,
    onSettled: () => onSettled?.() });
  if (terminals === undefined) return null;
  const button = { disabled: close.isPending, onClick: () => close.mutate(), children: close.isPending ? "Closing" : "Close" };
  return <>
    {quiet ? <button type="button" className={QUIET_BUTTON} {...button} /> : <Button variant="outline" {...button} />}
    {close.data != null && <p className="m-0" role="alert">{close.data === "Operator sign-in required" ? SIGN_IN_AGAIN : close.data}</p>}
  </>;
}

export function OutputText({ summary, text }: { summary: string; text: string }): React.JSX.Element {
  return <details>
    <summary className="cursor-pointer">{summary}</summary>
    <pre className="m-0 mt-2 whitespace-pre-wrap font-mono text-step--1 wrap-anywhere">{text}</pre>
  </details>;
}

const SHELL_FIELD = ".xterm-helper-textarea";

/** A tap on the key bar leaves the focus in a reply, where a password typed next would land. */
function takeFocus(event: React.MouseEvent<HTMLElement>): void {
  const box = event.currentTarget.closest("[data-ask-terminal]");
  const focused = document.activeElement;
  if (focused?.matches("input, textarea, [contenteditable]") === true && box?.contains(focused) === false) {
    const shell = box.querySelector<HTMLElement>(SHELL_FIELD);
    // A terminal still loading has no field to take the focus, and the reply must not keep it.
    if (shell === null) (focused as HTMLElement).blur();
    else shell.focus({ preventScroll: true });
  }
}

const showBox = (box: Element): void => box.scrollIntoView({ block: "nearest" });

/** A keyboard that opens over the focused terminal would cover it. A reply's keyboard moves nothing. */
function keepInSight(box: HTMLDivElement | null): (() => void) | undefined {
  if (box === null) return undefined;
  const resized = (): void => {
    const focused = document.activeElement;
    if (box.contains(focused) && focused?.matches(SHELL_FIELD) === true) showBox(box);
  };
  window.addEventListener("resize", resized);
  window.visualViewport?.addEventListener("resize", resized);
  return () => {
    window.removeEventListener("resize", resized);
    window.visualViewport?.removeEventListener("resize", resized);
  };
}

/** A command's terminal in a page's own layout, which scrolls it into sight when the operator types in it. */
export function TerminalBox({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div ref={keepInSight} data-ask-terminal className="flex h-[360px] min-w-0 flex-col gap-1"
    onFocus={event => { if (event.target.matches(SHELL_FIELD)) showBox(event.currentTarget); }}>
    {children}
  </div>;
}

export function TerminalBody({ pane, notice, keyRow }: Pick<TerminalFrameProps, "pane" | "notice" | "keyRow">): React.JSX.Element {
  return <>
    <div className="relative min-h-0 flex-1">
      <div className="absolute inset-0 overflow-hidden">{pane}</div>
      {notice}
    </div>
    {keyRow !== null && <div onClickCapture={takeFocus}>{keyRow}</div>}
  </>;
}
