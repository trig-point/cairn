import type { ReactNode } from "react";

interface PanelProps {
  children: ReactNode;
}

export function Panel({ children }: PanelProps): React.JSX.Element {
  return <section className="panel">{children}</section>;
}
