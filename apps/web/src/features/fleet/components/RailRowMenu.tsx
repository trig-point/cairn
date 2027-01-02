import { useRef } from "react";

import { FLEET_RAIL_TOUCH_EXEMPT_REASON, TOUCH_EXEMPT_ATTRIBUTE } from "../../../shared/touchTargets.ts";
import { useCoarsePointer } from "../../../shared/coarsePointer.ts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../../../shared/components/ContextMenu.tsx";
import "./RailRowMenu.css";

export interface RailRowMenuItem {
  /** Tells apart items that share a label, such as two groups with one name. */
  readonly id?: string;
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  /** The item moves the row, and the focus stays with it: on the row or its menu button. */
  readonly returnsFocus?: boolean;
  /** Why the item is disabled. */
  readonly title?: string;
  /** Marks the current choice among a submenu's items. */
  readonly checked?: boolean;
  /** Drawn before the label. Null keeps a symbol's room, so labels in one menu line up. */
  readonly symbol?: React.ReactNode;
}

export interface RailRowSubmenu {
  readonly label: string;
  readonly items: readonly RailRowMenuItem[];
  readonly disabled?: boolean;
  readonly title?: string;
  /** A line under the items that cannot be chosen. */
  readonly note?: string;
}

interface RailRowMenuProps {
  readonly items: readonly RailRowMenuItem[];
  readonly submenus?: readonly RailRowSubmenu[];
  /** The rail row itself; it must accept a ref and event handlers, as the row button does. */
  readonly children: React.JSX.Element;
}

/**
 * The context menu opens only from a contextmenu event with coordinates, so the button dispatches
 * one to the row using its own corner.
 */
function openRowMenuFrom(menuButton: HTMLButtonElement): void {
  const row = menuButton.previousElementSibling;
  if (row === null) {
    return;
  }
  const buttonBox = menuButton.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: buttonBox.right,
    clientY: buttonBox.bottom,
  }));
}

/**
 * The right-click menu on a fleet rail row. Rename is one item; other row actions join the list.
 * On a touch screen a long-press opens it, and a menu button beside the row opens it on tap.
 */
export function RailRowMenu({ items, submenus = [], children }: RailRowMenuProps): React.JSX.Element {
  const itemChosen = useRef(false);
  const openedFromButton = useRef<HTMLButtonElement | null>(null);
  const rowMoved = useRef(false);
  const rowElement = useRef<HTMLButtonElement>(null);
  const menuButtonElement = useRef<HTMLButtonElement>(null);
  const coarsePointer = useCoarsePointer();
  const trigger = <ContextMenuTrigger asChild ref={rowElement}>{children}</ContextMenuTrigger>;
  const reason = (entry: { disabled?: boolean; title?: string }): string | undefined =>
    coarsePointer && entry.disabled === true && entry.title?.trim() ? entry.title : undefined;
  const label = (text: string, detail: string | undefined): React.ReactNode => detail === undefined ? text : (
    <span className="rail-row-menu__label">{text}<span className="rail-row-menu__reason">{detail}</span></span>
  );
  const renderItem = (item: RailRowMenuItem): React.JSX.Element => (
    <ContextMenuItem
      key={item.id ?? item.label}
      className="rail-row-menu__item"
      disabled={item.disabled === true}
      title={reason(item) === undefined ? item.title : undefined}
      aria-current={item.checked === true ? "true" : undefined}
      onSelect={() => {
        itemChosen.current = item.returnsFocus !== true;
        rowMoved.current = item.returnsFocus === true;
        item.onSelect();
      }}
    >
      {item.symbol === undefined
        ? (item.checked === true ? <span aria-hidden="true">✓ </span> : null)
        : (
          // Both columns always stand, so every word begins at the same place.
          <>
            <span aria-hidden="true" className="rail-row-menu__symbol">{item.checked === true ? "✓" : null}</span>
            <span className="rail-row-menu__symbol">{item.symbol}</span>
          </>
        )}
      {label(item.label, reason(item))}
    </ContextMenuItem>
  );
  return (
    <ContextMenu onOpenChange={(open) => { if (open) itemChosen.current = rowMoved.current = false; }}>
      {coarsePointer ? (
        <div className="rail-row-menu__anchor">
          {trigger}
          <button
            ref={menuButtonElement}
            aria-haspopup="menu"
            aria-label="Row menu"
            className="rail-row-menu__button"
            {...{ [TOUCH_EXEMPT_ATTRIBUTE]: FLEET_RAIL_TOUCH_EXEMPT_REASON }}
            data-rail-row-menu-button=""
            type="button"
            onClick={(clickEvent) => {
              openedFromButton.current = clickEvent.currentTarget;
              openRowMenuFrom(clickEvent.currentTarget);
            }}
          >
            <span aria-hidden="true">⋯</span>
          </button>
        </div>
      ) : trigger}
      <ContextMenuContent
        className="rail-row-menu"
        data-rail-row-menu=""
        // A chosen item may put a field where the row was; returning focus to the row would take it.
        // Otherwise focus returns to whichever control opened the menu.
        onCloseAutoFocus={(event) => {
          // A disabled row (no session) cannot take the focus, so its menu button does.
          const movedTo = rowElement.current?.matches(":disabled") === true ? menuButtonElement.current : rowElement.current;
          const target = openedFromButton.current ?? (rowMoved.current ? movedTo : null);
          openedFromButton.current = null;
          if (itemChosen.current) {
            event.preventDefault();
          } else if (target !== null) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        {items.map(renderItem)}
        {submenus.map((submenu) => (
          <ContextMenuSub key={submenu.label}>
            <ContextMenuSubTrigger className="rail-row-menu__item" disabled={submenu.disabled === true}
              title={reason(submenu) === undefined ? submenu.title : undefined}>
              {label(submenu.label, reason(submenu))} <span aria-hidden="true">›</span>
            </ContextMenuSubTrigger>
            <ContextMenuPortal>
              <ContextMenuSubContent className="rail-row-menu">
                {submenu.items.map(renderItem)}
                {submenu.note === undefined ? null : <div className="rail-row-menu__note">{submenu.note}</div>}
              </ContextMenuSubContent>
            </ContextMenuPortal>
          </ContextMenuSub>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}
