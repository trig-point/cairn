import { NEEDS_WEB_ADDRESS, SETUP_CONNECT_COMMAND } from "@cairn/contract";
import { fileOnMain } from "../repositoryFiles.ts";

export function NeedsWebAddress({ feature }: { readonly feature?: string }): React.JSX.Element {
  return (
    <div className="grid gap-1 text-step--1 text-ink-2">
      {feature === undefined ? null : <p className="m-0 font-medium">{feature}</p>}
      <p className="m-0">{NEEDS_WEB_ADDRESS}</p>
      <p className="m-0">Run <code>{SETUP_CONNECT_COMMAND}</code> on the host.</p>
      <a className="w-fit underline" href={fileOnMain("docs/wiki/install/day-two.md", "add-a-web-address")} target="_blank" rel="noreferrer">Add a web address</a>
    </div>
  );
}
