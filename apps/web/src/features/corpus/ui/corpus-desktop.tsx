import { useState, type ComponentProps } from "react";

import { PortalContainerProvider } from "../../../shared/ui/portal-container.tsx";
import { corpusPortalContainer } from "./portal-container.ts";

/**
 * The root of a corpus surface: carries the `.corpus-desktop` theme scope and sends the shared
 * portaled components into the corpus portal root, which carries the same scope.
 */
export function CorpusDesktop({ className, ...props }: ComponentProps<"div">): React.JSX.Element {
  const [portalContainer] = useState(corpusPortalContainer);
  return (
    <PortalContainerProvider container={portalContainer}>
      <div className={className === undefined ? "corpus-desktop" : `corpus-desktop ${className}`} {...props} />
    </PortalContainerProvider>
  );
}
