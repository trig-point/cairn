import type { ComponentPropsWithoutRef, ReactNode } from "react";

import "./GroupBox.css";

export interface GroupBoxProps extends Omit<ComponentPropsWithoutRef<"section">, "aria-label"> {
  /** The group's name for assistive technology: the orchestrator, the named group, or the no-orchestrator label. */
  readonly label: string;
  readonly children: ReactNode;
}

/** One group of agents drawn as a box: the head on top, its lanes under a guide line. */
export function GroupBox({ label, className, children, ...sectionProps }: GroupBoxProps): React.JSX.Element {
  return (
    <section {...sectionProps} aria-label={label} className={className === undefined ? "group-box" : `group-box ${className}`}>
      {children}
    </section>
  );
}

export interface GroupLanesProps extends ComponentPropsWithoutRef<"div"> {
  readonly children: ReactNode;
}

/** The lanes under a group's head, tied to it by the guide line. */
export function GroupLanes({ className, children, ...divProps }: GroupLanesProps): React.JSX.Element {
  return (
    <div {...divProps} className={className === undefined ? "group-box__lanes" : `group-box__lanes ${className}`}>
      {children}
    </div>
  );
}
