import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../shared/ui/index.ts";
import { kindText } from "./architectureDiagram.ts";
import { connectionsOf, type ListedConnection } from "./levels.ts";
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";

type Box = GroupedArchitectureModel["boxes"][number];
type FileHref = (path: string) => string;
export type OutdatedLinks = readonly { readonly path: string; readonly symbol: string }[];

// The app's global button rule is unlayered, so dropping its border and fill takes important utilities.
const TAB_CLASS = "flex-none rounded-none border-0! bg-transparent! px-2";

type LinkProps = { readonly fileHref: FileHref; readonly outdated: OutdatedLinks | undefined };

function CodeLinks({ pointers, fileHref, outdated }: LinkProps & { readonly pointers: Box["pointers"] }): React.JSX.Element {
  return (
    <ul className="m-0 grid list-none gap-1 p-0">
      {pointers.map((pointer) => (
        <li key={`${pointer.path} ${pointer.symbol}`} className="min-w-0 break-words">
          <a href={fileHref(pointer.path)} target="_blank" rel="noreferrer" title={pointer.symbol}>{pointer.path}</a>
          {outdated?.some((link) => link.path === pointer.path && link.symbol === pointer.symbol) ? <span className="ml-2 text-[var(--color-caution)]">Link out of date</span> : null}
        </li>
      ))}
    </ul>
  );
}

function ConnectionList({ title, rows, ...links }: LinkProps & { readonly title: string; readonly rows: readonly ListedConnection[] }): React.JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title} className="grid gap-1">
      <h3 className="m-0 text-step-0 font-semibold">{title}</h3>
      <ul className="m-0 grid list-none gap-2 p-0">
        {rows.map(({ connection, from, to }) => (
          <li key={connection.id}>
            <div>{from.name} → {to.name} <span className="text-ink-2">({connection.kind})</span></div>
            <div className="text-ink-2">{connection.label}</div>
            <CodeLinks pointers={connection.pointers} {...links} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The shown box: a summary that stays put, its open action, and its details and connections as tabs. */
export function DetailsPanel({ model, box, fileHref, outdated, onViewParts }: {
  readonly model: GroupedArchitectureModel;
  readonly box: Box;
  readonly fileHref: FileHref;
  readonly outdated: OutdatedLinks | undefined;
  /** Absent when the box has no parts to open. */
  readonly onViewParts: ((id: string) => void) | undefined;
}): React.JSX.Element {
  const { outgoing, incoming } = connectionsOf(model, box);
  return (
    <aside aria-label="Details" className="flex min-w-0 flex-col gap-3 overflow-auto rounded border border-border p-4 lg:h-[calc(100vh-10rem)] lg:min-h-80">
      <div className="grid gap-2">
        <h2 className="m-0 text-step-1 font-semibold">{box.name}</h2>
        <div className="text-ink-2">{kindText(box)} · {box.technology}</div>
        <p className="m-0">{box.description}</p>
        {onViewParts === undefined ? null : <button type="button" className="justify-self-start" onClick={() => { onViewParts(box.id); }}>View {box.name} parts</button>}
      </div>
      <Tabs defaultValue="details" className="min-h-40 flex-1">
        <TabsList aria-label="Box information" variant="line" className="w-full justify-start border-b border-border p-0">
          <TabsTrigger value="details" className={TAB_CLASS}>Details</TabsTrigger>
          <TabsTrigger value="connections" className={TAB_CLASS}>Connections</TabsTrigger>
        </TabsList>
        <TabsContent value="details" className="min-h-0 overflow-auto">
          <div className="grid gap-3">
            <p className="m-0">{box.details}</p>
            {box.libraries === undefined || box.libraries.length === 0 ? null : <div>Libraries: {box.libraries.join(", ")}</div>}
            <section aria-label="Code" className="grid gap-1">
              <h3 className="m-0 text-step-0 font-semibold">Code</h3>
              <CodeLinks pointers={box.pointers} fileHref={fileHref} outdated={outdated} />
            </section>
          </div>
        </TabsContent>
        <TabsContent value="connections" className="min-h-0 overflow-auto">
          <div className="grid gap-3">
            <ConnectionList title="Out" rows={outgoing} fileHref={fileHref} outdated={outdated} />
            <ConnectionList title="In" rows={incoming} fileHref={fileHref} outdated={outdated} />
          </div>
        </TabsContent>
      </Tabs>
    </aside>
  );
}
