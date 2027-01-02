import { Link, useRouter, type AnyRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { DropdownMenu } from "radix-ui";

import { useOptionalAuth } from "../auth.js";
import { useAskSession } from "../operator-asks.tsx";
import { OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH } from "@cairn/contract";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { WORKFLOW_CHANGES_PAGE_PATH } from "@cairn/contract/workflow-change-view";
import { useOptionalBuildRevisionNotice } from "../BuildRevisionProvider.tsx";
import { useOptionalFleetSource } from "../../shared/fleet/source.js";
import { formatHostUpdateNotice } from "../../shared/fleet/transport.js";
import { webConfig } from "../config.ts";
import { BuildRevisionNotice } from "../components/BuildRevisionNotice.tsx";
import { canSignOut, signOut } from "../signOut.ts";
import { railWidthBounds } from "../../shared/railWidth.ts";
import { RailEffectiveWidthContext } from "../../shared/railEffectiveWidth.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { useRememberedScroll } from "./useRememberedScroll.ts";
import { AgentsViewLink, BackToAgents, useSettleAgentsViewTarget } from "./agentsView.tsx";
import { useRememberedCorpusSearch } from "../../features/corpus/adapters/corpus-session.tsx";
import "./Shell.css";

const SAFE_AREA_PADDING = "pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]";

/** A page's own entry in the app bar menu, listed after Spawn agent. */
interface ShellMenuItem {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  /** Why a disabled item is disabled, shown on hover. */
  readonly title?: string;
  /** Listed only while the shell draws the rail, for an item whose result appears on it. */
  readonly onlyWithRail?: boolean;
}

export interface ShellProps {
  headerContent?: ReactNode;
  floatingNotice?: ReactNode;
  /** Extra items for the app bar menu. */
  menuItems?: readonly ShellMenuItem[];
  topStrip?: ReactNode;
  rail?: ReactNode;
  railHandle?: ReactNode;
  railWidth?: number;
  center?: ReactNode;
  rememberCenterScroll?: boolean;
  bottomStrip?: ReactNode;
  /** In the phone range, the centre fills the screen alone, with no header, strips or rail. */
  phoneFullScreen?: boolean;
  /** The page has no rail at any width, so its centre takes the full width on desktop too. */
  railless?: boolean;
  /** On a menu-opened page the app bar shows Back to the agents view, after the menu button. */
  backToAgents?: boolean;
}

function railGridStyle(railWidth: number, railless: boolean): CSSProperties {
  return {
    "--cairn-center-min-width": railless ? "0px" : "12rem",
    "--cairn-rail-width": `${railWidth}px`,
    gridTemplateColumns: railless ? "minmax(0, 1fr)" : "minmax(0, var(--cairn-rail-width)) minmax(var(--cairn-center-min-width), 1fr)",
  } as CSSProperties;
}

export function Shell({
  headerContent,
  floatingNotice,
  menuItems = [],
  topStrip,
  rail,
  railHandle,
  railWidth = railWidthBounds.default,
  center,
  rememberCenterScroll = true,
  bottomStrip,
  phoneFullScreen = false,
  railless: raillessPage = false,
  backToAgents = false,
}: ShellProps): React.JSX.Element {
  const buildRevisionBanner = useBuildRevisionBanner();
  const hostUpdateBanner = useHostUpdateBanner();
  useSettleAgentsViewTarget();
  // Storybook renders the shell on its own, so the router links degrade to plain
  // anchors there without requiring each story to mount a router. Outside a
  // provider the hook returns the context default, which is null.
  const optionalRouter: AnyRouter | null | undefined = useRouter({ warn: false });
  const hasRouter = optionalRouter !== null && optionalRouter !== undefined;
  const rememberedCorpusSearch = useRememberedCorpusSearch();
  const layoutRange = useLayoutRange();
  const showsFullScreen = layoutRange === "phone" && phoneFullScreen;
  const railColumnElement = useRef<HTMLDivElement | null>(null);
  const railScrollElement = useRef<HTMLDivElement | null>(null);
  const centerScrollElement = useRef<HTMLElement | null>(null);
  // Only the phone leaves the list for a page of its own, so only there does coming back need its place.
  const scrollMemoryKey = layoutRange === "phone" && hasRouter
    ? optionalRouter.state.location.pathname
    : null;
  useRememberedScroll(railScrollElement, scrollMemoryKey === null ? null : `${scrollMemoryKey}\u0000rail`);
  useRememberedScroll(centerScrollElement, scrollMemoryKey === null || !rememberCenterScroll ? null : `${scrollMemoryKey}\u0000center`);
  const [effectiveRailWidth, setEffectiveRailWidth] = useState<number | null>(null);

  const measureRailColumn = useCallback(() => {
    const columnElement = railColumnElement.current;
    if (columnElement !== null) {
      setEffectiveRailWidth(Math.round(columnElement.getBoundingClientRect().width));
    }
  }, []);

  useLayoutEffect(measureRailColumn, [measureRailColumn, railWidth]);

  useEffect(() => {
    const columnElement = railColumnElement.current;
    if (columnElement === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(measureRailColumn);
    observer.observe(columnElement);
    return () => {
      observer.disconnect();
    };
  }, [measureRailColumn, showsFullScreen]);

  const inner = layoutRange === "inner";
  // A full-screen page keeps the same tree with its chrome left out, so crossing 640 px remounts nothing.
  // A phone never splits into a rail and a centre; every phone page is a single column.
  const phone = layoutRange === "phone";
  // On the inner screen a page without a rail gives its center the full width.
  const railless = phone || raillessPage || (inner && rail === undefined);
  const railShown = !railless && rail !== undefined;
  const chrome = showsFullScreen ? NO_CHROME : { topStrip, rail: phone ? null : rail, bottomStrip };
  const shellRows = showsFullScreen ? "grid-rows-[auto_minmax(0,1fr)_auto]" : "grid-rows-[auto_auto_minmax(0,1fr)_auto]";
  const railColumnStyle = railGridStyle(railWidth, railless);


  return (
    // The frame and both scrollers are positioned, so that they clip hidden absolute text in their rows.
    // Otherwise that text makes the whole page as long as the list.
    <div
      className={`relative grid h-[var(--cairn-page-height,100dvh)] w-full ${layoutRange === "desktop" ? "min-h-[36rem] has-[[data-soft-keyboard=open]]:min-h-0 " : ""}${shellRows} overflow-hidden bg-bg ${SAFE_AREA_PADDING} text-ink`}
      data-layout-range={layoutRange}
      data-shell-fullscreen={showsFullScreen ? "" : undefined}
    >
      {floatingNotice}
      {showsFullScreen ? null : (
        <ShellHeader
          homeLink={layoutRange !== "desktop"}
          backToAgents={backToAgents}
          corpusSearch={rememberedCorpusSearch}
          hasRouter={hasRouter}
          headerContent={headerContent}
          menuItems={railShown ? menuItems : menuItems.filter((item) => item.onlyWithRail !== true)}
        />
      )}

      <div className="min-w-0">
        {hostUpdateBanner}
        {buildRevisionBanner}
        {chrome.topStrip}
      </div>

      <div className="grid min-h-0" style={railColumnStyle}>
        <RailEffectiveWidthContext.Provider value={effectiveRailWidth}>
          <div
            className={`${railless ? "hidden" : "flex"} min-h-0 min-w-0 border-r border-border bg-bg`}
            ref={railColumnElement}
          >
            {/* A pinned ask row covers the rail's top edge and sets this scroller's clearance to its own height. */}
            <div
              className="relative min-h-0 min-w-0 flex-1 overflow-auto [&:has([data-operator-asks-pinned])]:scroll-pt-11"
              data-rail-scroller=""
              ref={railScrollElement}
            >
              {chrome.rail}
            </div>
            {railShown ? railHandle : null}
          </div>
        </RailEffectiveWidthContext.Provider>
        <main className="relative min-h-0 min-w-[var(--cairn-center-min-width)] overflow-auto" ref={centerScrollElement}>
          {/* On a short inner screen the center keeps a working height and scrolls under the app bar. */}
          <div className={inner ? "h-full min-h-[28rem] has-[[data-soft-keyboard=open]]:min-h-0" : "contents"} data-shell-center="">{center}</div>
        </main>
      </div>

      {/* Under an open keyboard the strip would stand between a page's keys and the keyboard. */}
      <footer className="min-w-0 in-[:has([data-soft-keyboard=open])]:hidden">{chrome.bottomStrip}</footer>
    </div>
  );
}

interface AppBarMenuProps {
  readonly hasRouter: boolean;
  readonly corpusSearch: ReturnType<typeof useRememberedCorpusSearch>;
  readonly menuItems: readonly ShellMenuItem[];
  readonly onSignOut: (() => void) | null;
}

/** The app bar menu: agents, spawn, the page's own items, corpus, settings and sign out. */
function AppBarMenu({ hasRouter, corpusSearch, menuItems, onSignOut }: AppBarMenuProps): React.JSX.Element {
  const layoutRange = useLayoutRange();
  const { count, unreadAnswers } = useAskSession();
  const answersLabel = unreadAnswers === undefined ? "Operator answers" : `Operator answers (${String(unreadAnswers)})`;
  const asksLabel = count === undefined ? "Operator asks" : `Operator asks (${count})`;
  // A page item runs once the menu has closed, so a field it opens keeps focus.
  const pendingItem = useRef<(() => void) | null>(null);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger aria-label="Menu" className="cairn-app-bar__menu-button" data-walk="app-menu">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          collisionPadding={8}
          className="cairn-app-bar__menu"
          sideOffset={4}
          onCloseAutoFocus={(event) => {
            const chosen = pendingItem.current;
            if (chosen !== null) {
              pendingItem.current = null;
              event.preventDefault();
              chosen();
            }
          }}
        >
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            <AgentsViewLink hasRouter={hasRouter} walk="agents-nav">Agents</AgentsViewLink>
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? (
              <Link data-walk="spawn-nav" to={webConfig.spawnRoutePath} search={{ machine: undefined, parent: undefined, parentMachine: undefined }}>
                Spawn agent
              </Link>
            ) : <a data-walk="spawn-nav" href={webConfig.spawnRoutePath}>Spawn agent</a>}
          </DropdownMenu.Item>
          {menuItems.map((item) => (
            <DropdownMenu.Item
              key={item.label}
              className="cairn-app-bar__menu-item"
              disabled={item.disabled === true}
              title={item.title}
              onSelect={() => {
                pendingItem.current = item.onSelect;
              }}
            >
              {item.label}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter
              ? <Link data-walk="corpus-nav" to={webConfig.corpusRoutePath} search={corpusSearch}>Corpus</Link>
              : <a data-walk="corpus-nav" href={webConfig.corpusRoutePath}>Corpus</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter
              ? <Link to="/fleet/health" search={{ member: undefined }}>Fleet Health</Link>
              : <a href="/fleet/health">Fleet Health</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? <Link to="/usage">Usage</Link> : <a href="/usage">Usage</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? <Link to="/tracked-work" search={{}}>Tracked work</Link> : <a href="/tracked-work">Tracked work</a>}
          </DropdownMenu.Item>
          {layoutRange !== "phone" ? (
            <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
              {hasRouter ? <Link to="/architecture" search={{}}>Architecture</Link> : <a href="/architecture">Architecture</a>}
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? <Link to={OPERATOR_ASKS_PATH}>{asksLabel}</Link> : <a href={OPERATOR_ASKS_PATH}>{asksLabel}</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? <Link to={OPERATOR_ANSWERS_PATH}>{answersLabel}</Link> : <a href={OPERATOR_ANSWERS_PATH}>{answersLabel}</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter ? <Link to={WORKFLOW_CHANGES_PAGE_PATH}>Workflow changes</Link> : <a href={WORKFLOW_CHANGES_PAGE_PATH}>Workflow changes</a>}
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="cairn-app-bar__menu-item">
            {hasRouter
              ? <Link data-walk="settings-nav" to="/settings">Settings</Link>
              : <a data-walk="settings-nav" href="/settings">Settings</a>}
          </DropdownMenu.Item>
          {onSignOut === null ? null : (
            <>
              <DropdownMenu.Separator className="cairn-app-bar__menu-separator" />
              <DropdownMenu.Item className="cairn-app-bar__menu-item" data-walk="sign-out" onSelect={onSignOut}>
                Sign out
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

const NO_CHROME = { topStrip: null, rail: null, bottomStrip: null } as const;

const HOME_CLASS_NAME = "cairn-app-bar__home text-step-2 font-semibold tracking-tight";

function useHostUpdateBanner(): ReactNode {
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? (() => undefined), [source]);
  const read = useCallback(() => (source === null ? null : formatHostUpdateNotice(source.snapshot().transport)), [source]);
  const notice = useSyncExternalStore(subscribe, read, read);
  return notice === null ? null : (
    <div aria-live="polite" className="border-b border-caution bg-bg-sunk px-5 py-2 text-step--1 text-caution" data-host-update-notice="" role="status">
      {notice}
    </div>
  );
}

function useBuildRevisionBanner(): ReactNode {
  const buildRevisionContext = useOptionalBuildRevisionNotice();
  if (buildRevisionContext === null || buildRevisionContext.notice === null || buildRevisionContext.notice.dismissed) {
    return null;
  }
  return (
    <BuildRevisionNotice
      onDismiss={buildRevisionContext.dismiss}
      onReload={buildRevisionContext.reload}
    />
  );
}

interface ShellHeaderProps {
  /** The desktop shows the name as plain text; the phone and inner screen link it home. */
  readonly homeLink: boolean;
  readonly backToAgents: boolean;
  readonly corpusSearch: ReturnType<typeof useRememberedCorpusSearch>;
  readonly hasRouter: boolean;
  readonly headerContent: ReactNode;
  readonly menuItems: readonly ShellMenuItem[];
}

/** The app bar in every range: the menu, the product's name, and the page's counts. */
function ShellHeader({ homeLink, backToAgents, corpusSearch, hasRouter, headerContent, menuItems }: ShellHeaderProps): React.JSX.Element {
  const auth = useOptionalAuth();
  const showSignOut = canSignOut(auth);
  return (
    <header className="cairn-app-bar">
      <AppBarMenu
        corpusSearch={corpusSearch}
        hasRouter={hasRouter}
        menuItems={menuItems}
        onSignOut={showSignOut && auth !== null ? () => signOut(auth) : null}
      />
      {backToAgents ? <BackToAgents hasRouter={hasRouter} walk="back-to-agents" /> : null}
      {!homeLink
        ? <span className={HOME_CLASS_NAME}>{PRODUCT_NAME}</span>
        : hasRouter
          ? <Link aria-label={`${PRODUCT_NAME} home`} className={HOME_CLASS_NAME} to="/">{PRODUCT_NAME}</Link>
          : <a aria-label={`${PRODUCT_NAME} home`} className={HOME_CLASS_NAME} href="/">{PRODUCT_NAME}</a>}
      <div className="cairn-app-bar__content">{headerContent}</div>
    </header>
  );
}
