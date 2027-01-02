import { Link, useLocation, useNavigate, useRouteContext, useSearch } from "@tanstack/react-router";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { DISK_NAMES, DISK_NOT_READ, diskSpaceText, type FleetHealthSnapshotMessage } from "@cairn/contract";

import { NeedsWebAddress } from "../../shared/components/NeedsWebAddress.tsx";
import { diskSpace, evidenceAge, evidenceCurrent, healthClock, laneSignInHelp, memberDisks, memberFeedState, reviewSignInHelp, type DiskReading,
  type Evidence, type HealthClock, type LaneReading, type ReviewReading, type ServiceReading } from "../../features/fleet/health/model.ts";
import type { MachineFeed } from "../../shared/fleet/model.ts";
import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { listenForPageWake } from "../../features/transport/index.ts";
import type { FleetHealthReading } from "../../features/transport/fleet-health.ts";
import { connectorRestartInstruction } from "../../shared/chromeFormat.ts";
import { Button } from "../../shared/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/popover.tsx";
import { loginRedirectTarget, useOptionalAuth } from "../auth.ts";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { Shell } from "../layout/Shell.tsx";

const refreshIntervalMs = 5_000;
const ageIntervalMs = 1_000;
const unavailable: FleetHealthReading = { kind: "unavailable" };
const readUnavailable = () => unavailable;
const subscribeUnavailable = () => () => undefined;
const healthRoute = "/_authenticated/fleet/health";
type KeyFailure = NonNullable<FleetHealthSnapshotMessage["gatewayKeyFailures"]>[number];
const keyFailureReasons: Record<KeyFailure["reason"], string> = {
  "no-answer": "Gateway machine did not answer", refused: "Gateway machine refused the check", unavailable: "Balancer unavailable",
  "install-unreadable": "Install record unreadable",
  "container-unreachable": "Container unreachable", "container-mismatch": "Unexpected container",
  "store-unreadable": "Key store unreadable", "delete-unconfirmed": "Key deletion unconfirmed",
  "key-left": "Removed key not deleted", "key-not-given": "Key not accepted",
};
const linkClass = "text-accent underline underline-offset-4";
const serviceLabels = new Map([
  ["host", "Host"], ["member-feed", "Member feed"], ["corpus", "Corpus"], ["inference-gateway", "Inference gateway"],
]);
const serviceStates: Record<ServiceReading["state"], string> = {
  live: "Live", unavailable: "Unavailable", unknown: "Unknown", stale: "Stale",
  unsupported: "Unsupported", disabled: "Disabled",
};
const reasons: Record<NonNullable<ServiceReading["reason"]>, string> = {
  "feed-unavailable": "Feed unavailable", "probe-failed": "Check failed", "probe-timeout": "Check timed out",
  "no-reading": "Waiting for a reading", expired: "Reading expired", "upgrade-needed": "Upgrade required",
  "not-configured": "Not configured", "member-offline": "Member offline", "no-accounts": "No accounts",
};
const laneModes: Record<LaneReading["authMode"], string> = {
  "own-login": "Own login", gateway: "Inference gateway", "configured-route": "Configured route",
  "pane-key": "Pane key", unknown: "Unknown",
};
const reviewModes: Record<ReviewReading["requiredAuthMode"], string> = {
  "codex-chatgpt-file": "ChatGPT file store", "claude-first-party": "Claude account", unknown: "Unknown",
};
const reviewNames: Record<ReviewReading["seat"], string> = {
  "codex-gpt-6.2-sol": "Codex", sonnet: "Sonnet", conventions: "Conventions", "musewonder-1.0": "Muse",
};
const reviewPlatforms: Record<ReviewReading["platform"], string> = {
  supported: "Supported", "process-containment-unavailable": "Process containment unavailable",
  "isolation-unqualified": "Isolation unqualified", unknown: "Unknown",
};
const qualificationLabels = { allowed: "Allowed", unavailable: "Unavailable", unknown: "Unknown" };
const versionLabels = { qualified: "Qualified", unsupported: "Unsupported", unknown: "Unknown" };
const loginLabels = {
  "signed-in": "Signed in, unverified", "signed-out": "Signed out", unqualified: "Login unqualified",
  unknown: "Unknown", stale: "Stale",
};
const agentNames = { claude: "Claude Code", codex: "Codex" };
const serviceSources = new Map([
  ["host-reply", "Authenticated host reply"], ["corpus-reader", "Corpus read"], ["feed-authority", "Member feed"],
  ["connector-probe", "Member probe"], ["fleet-config", "Fleet configuration"],
]);

function ReadingAge({ reading, clock }: { reading: Evidence; clock: HealthClock }): React.JSX.Element {
  const expiresIn = evidenceCurrent(reading, clock) ? Math.ceil((reading.expiresInMs - clock.elapsedMs) / 1_000) : undefined;
  return (
    <span className="text-step--1 text-ink-2 tabular-nums">
      {evidenceAge(reading, clock)}
      {expiresIn !== undefined && <span className="block">Expires in {expiresIn}s</span>}
    </span>
  );
}

function ServiceHelp({ reading }: { reading: ServiceReading }): React.JSX.Element {
  const member = reading.kind === "member-feed";
  const corpus = reading.kind === "corpus";
  const guidance = member
    ? reading.reason === "upgrade-needed" ? "Compare the host and member releases." : connectorRestartInstruction(reading.nodeId)
    : corpus ? "Check the corpus folder on the host."
      : reading.kind === "inference-gateway"
        ? reading.reason === "no-accounts" ? "Add an account in Settings." : "Check the balancer on the named machine."
        : "Check the sidecar service on the host.";
  return (
    <details className="text-step--1">
      <summary className="cursor-pointer text-accent">Troubleshoot</summary>
      <p className="my-1">{guidance}</p>
      {corpus ? <Link className={linkClass} to="/corpus" search={{ nodeId: reading.nodeId, relativePath: undefined }}>Open Corpus</Link>
        : <Link className={linkClass} to="/settings" hash={reading.kind === "inference-gateway" ? "providers" : "machines-fleet"}>Open Settings</Link>}
    </details>
  );
}

// A popover, not a hover tooltip, so that a tap and the keyboard reach the reason.
function KeyFailureLine({ failure }: { failure: KeyFailure }): React.JSX.Element {
  const reason = keyFailureReasons[failure.reason];
  const names = ([["Key left", failure.removedNodeIds], ["No key", failure.withoutKeyNodeIds]] as const)
    .flatMap(([label, nodeIds]) => nodeIds.length === 0 ? [] : [`${label}: ${nodeIds.join(", ")}`]);
  return (
    <Popover>
      <PopoverTrigger data-ui-button="" className="cursor-pointer break-words pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] text-left text-step--1 text-caution underline decoration-dotted underline-offset-4" title={reason}>
        {names.length === 0 ? "Cannot manage keys" : names.join(" · ")}
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Reason" className="w-auto p-2 text-step--1">{reason}</PopoverContent>
    </Popover>
  );
}

function ServiceRow({ reading, clock, keyFailure, keysUnchecked, machineFeed }: {
  reading: ServiceReading; clock: HealthClock; keyFailure?: KeyFailure | undefined; keysUnchecked?: boolean; machineFeed?: MachineFeed | undefined;
}): React.JSX.Element {
  const state = reading.kind === "member-feed" ? memberFeedState(reading, clock, machineFeed)
    : evidenceCurrent(reading, clock) ? reading.state : "stale";
  const label = serviceLabels.get(reading.kind);
  const status = state === "live" && reading.kind === "inference-gateway" ? "Reachable" : serviceStates[state];
  const tone = state === "live" ? "text-ok" : state === "disabled" ? "text-ink-2" : "text-caution";
  return (
    <li className="grid min-w-0 gap-1 py-3 sm:grid-cols-[minmax(0,1fr)_9rem_8rem] sm:gap-4">
      <div className="min-w-0">
        <span className="font-medium">{label ?? reading.kind}</span>
        <p className="m-0 break-words text-step--1 text-ink-2">
          {reading.nodeId}{reading.route === undefined ? "" : ` · ${reading.route}`}
        </p>
        {keyFailure !== undefined && <KeyFailureLine failure={keyFailure} />}
        {keysUnchecked === true && <p className="m-0 text-step--1 text-caution">Keys not checked</p>}
        <p className="m-0 text-step--1 text-ink-2">{serviceSources.get(reading.source) ?? reading.source}</p>
      </div>
      <div>
        <span className={tone}>{status}</span>
        {state === reading.state && reading.reason !== undefined && (
          <p className="m-0 text-step--1 text-ink-2">{reasons[reading.reason]}</p>
        )}
        {state !== "live" && state !== "disabled" && label !== undefined && (
          <ServiceHelp reading={reading} />
        )}
      </div>
      <ReadingAge reading={reading} clock={clock} />
    </li>
  );
}

function SignInHelp({ agent, nodeId, profile, review }: {
  agent: "claude" | "codex"; nodeId: string; profile: string; review: boolean;
}): React.JSX.Element {
  const command = agent === "claude" ? "claude auth login"
    : review ? `codex -c 'cli_auth_credentials_store="file"' login` : "codex login";
  const account = agent === "claude" ? "Claude account" : "ChatGPT account";
  const profileHint = agent === "codex" ? "Match the launcher’s CODEX_HOME or use its default Codex directory."
    : review ? "Use the review service account’s default Claude profile. Unset any shell CLAUDE_CONFIG_DIR override."
      : "Match the lane’s CLAUDE_CONFIG_DIR, if set.";
  const status = agent === "claude" ? "claude auth status"
    : `codex -c 'cli_auth_credentials_store="file"' login status`;
  return (
    <details className="rounded border border-border px-3 py-2 text-step--1">
      <summary className="cursor-pointer font-medium text-accent">Sign in yourself</summary>
      <ol className="mb-2 mt-3 grid gap-2 pl-5">
        <li>Open a terminal on <strong>{nodeId}</strong> as the account that runs {profile}.</li>
        <li>{profileHint}</li>
        {review && <li>Check <code className="break-words">{status}</code>. Continue only if signed out.</li>}
        <li>Run <code className="break-words">{command}</code> and choose the {account} for {profile}.</li>
      </ol>
      <p className="m-0 text-ink-2">Account identity unknown</p>
    </details>
  );
}

function SeatRow({ title, facts, stale, reading, clock, children }: {
  title: string; facts: readonly (readonly [string, string])[]; stale: boolean;
  reading: Evidence; clock: HealthClock; children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <li className="grid min-w-0 gap-2 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="m-0 font-semibold">{title}</h4>
        <span className="flex gap-2">
          {stale && <span className="text-step--1 text-caution">Stale</span>}
          <ReadingAge reading={reading} clock={clock} />
        </span>
      </div>
      <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2 text-step--1">
        {facts.map(([label, value]) => (
          <div className="min-w-0" key={label}>
            <dt className="text-ink-2">{label}</dt>
            <dd className="m-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {children}
    </li>
  );
}

function LaneSeat({ reading, clock }: { reading: LaneReading; clock: HealthClock }): React.JSX.Element {
  const title = `${agentNames[reading.agent]} lane`;
  const login = reading.localSignIn;
  const signIn = login === undefined || login.state === "unknown" ? "Unknown" : evidenceCurrent(login, clock) ? loginLabels[login.state] : "Stale";
  const help = laneSignInHelp(reading, clock);
  return (
    <SeatRow title={title} reading={reading} clock={clock} stale={!evidenceCurrent(reading, clock)} facts={[
      ["CLI", reading.setup === "present" ? reading.cliVersion ?? "Installed" : reading.setup === "missing" ? "Missing" : "Unknown"],
      ["Launch policy", qualificationLabels[reading.qualification]], ["Auth mode", laneModes[reading.authMode]],
      ["Local sign-in", login === undefined ? signIn : `${signIn} · ${evidenceAge(login, clock)}`],
      ["Provider acceptance", "Unverified"],
    ]}>
      {help !== undefined && <SignInHelp agent={help} nodeId={reading.nodeId} profile={title} review={false} />}
    </SeatRow>
  );
}

function ReviewSeat({ reading, clock }: { reading: ReviewReading; clock: HealthClock }): React.JSX.Element {
  const title = `${reviewNames[reading.seat]} review`;
  const current = evidenceCurrent(reading, clock);
  const help = reviewSignInHelp(reading, clock);
  const signIn = current || reading.login === "unknown" ? loginLabels[reading.login] : "Stale";
  const version = reading.seat === "musewonder-1.0" ? "Unsupported" : versionLabels[reading.version];
  return (
    <SeatRow title={title} reading={reading} clock={clock} stale={!current} facts={[
      ["Platform", reviewPlatforms[reading.platform]], ["Startup policy", qualificationLabels[reading.policy]],
      ["CLI version", reading.cliVersion === undefined ? version : `${reading.cliVersion} · ${version}`],
      ["Auth mode", reviewModes[reading.requiredAuthMode]], ["Local sign-in", signIn],
      ["Provider acceptance", "Unverified"],
    ]}>
      {help !== undefined && <SignInHelp agent={help} nodeId={reading.nodeId} profile={title} review />}
    </SeatRow>
  );
}

function DiskLine({ reading, clock }: { reading: DiskReading; clock: HealthClock }): React.JSX.Element {
  const space = diskSpace(reading, clock);
  return (
    <li className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3">
      <span className="font-medium">{DISK_NAMES[reading.use]}</span>
      <span className="flex gap-2">
        {space?.low === true && <span className="text-caution">Low</span>}
        <span className={space === undefined ? "text-ink-2" : "tabular-nums"}>{space === undefined ? DISK_NOT_READ : diskSpaceText(space)}</span>
      </span>
    </li>
  );
}

function HealthSnapshot({ snapshot, clock, member, hash, machineFeeds }: {
  snapshot: FleetHealthSnapshotMessage; clock: HealthClock; member: string | undefined; hash: string; machineFeeds: readonly MachineFeed[];
}): React.JSX.Element {
  const feeds = new Map(snapshot.readings.filter(row => row.kind === "member-feed").map(row => [row.nodeId, row]));
  const lanes = snapshot.laneCredentials ?? [];
  const reviews = snapshot.reviewCredentials ?? [];
  const members = new Set([...feeds.keys(), ...lanes.map(row => row.nodeId), ...reviews.map(row => row.nodeId)]);
  const target = hash !== "" && members.has(hash) ? hash : undefined;
  const filter = target === undefined ? member : undefined;
  const services = snapshot.readings.filter(row => row.kind !== "member-feed"
    && (filter === undefined || row.kind !== "inference-gateway" || row.route === undefined || row.nodeId === filter));
  const keyFailures = (snapshot.gatewayKeyFailures ?? []).filter(failure => filter === undefined || failure.nodeId === filter);
  const keyFailureFor = (row: ServiceReading) => row.kind === "inference-gateway"
    ? keyFailures.find(failure => failure.nodeId === row.nodeId && failure.balancer === row.route) : undefined;
  // A balancer without a probe reading on its machine, as Gemini can be, still needs its line.
  const unplaced = keyFailures.filter(failure => !services.some(row => keyFailureFor(row) === failure));
  const selected = [...members].filter(nodeId => filter === undefined || nodeId === filter);
  const hostNodeId = snapshot.readings.find(row => row.kind === "host")?.nodeId;
  const host = selected.filter(nodeId => nodeId === hostNodeId);
  const others = selected.filter(nodeId => nodeId !== hostNodeId);
  const servicesHeadingId = useId();
  const hostHeadingId = useId();
  const membersHeadingId = useId();
  const servicesSection = useRef<HTMLElement>(null);
  const targetSection = useRef<HTMLElement>(null);
  const scrollTail = useRef<HTMLDivElement>(null);
  const lastScroll = useRef({ hash: "", found: false });
  useLayoutEffect(() => {
    // Wait for late readings without jumping back on a later refresh.
    const pane = servicesSection.current?.closest("main");
    if (pane === undefined || pane === null) return;
    const section = targetSection.current;
    const tail = scrollTail.current;
    const content = tail?.parentElement;
    const sizeTail = () => {
      if (section === null || tail === null || content == null) return;
      const bottomPadding = Number.parseFloat(getComputedStyle(content).paddingBottom);
      const remaining = tail.getBoundingClientRect().top - section.getBoundingClientRect().top + bottomPadding;
      tail.style.height = `${Math.max(0, Math.ceil(pane.clientHeight - remaining))}px`;
    };
    sizeTail();
    const previous = lastScroll.current;
    if (previous.hash !== hash || (!previous.found && section !== null)) {
      pane.scrollTop = section === null ? 0
        : pane.scrollTop + section.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      lastScroll.current = { hash, found: section !== null };
    }
    if (content == null) return;
    const observer = new ResizeObserver(sizeTail);
    observer.observe(pane);
    observer.observe(content);
    return () => observer.disconnect();
  }, [hash, target]);
  // "All members" stands once, on the first section of machines.
  const heading = (id: string, name: "Host" | "Members") => (
    <div className="flex items-baseline justify-between gap-3">
      <h2 className="m-0 text-step-1 font-semibold" id={id}>{name}</h2>
      {filter !== undefined && (name === "Host" || host.length === 0)
        && <Link className={linkClass} to="/fleet/health" search={{ member: undefined }}>All members</Link>}
    </div>
  );
  const memberCard = (nodeId: string) => {
        const feed = feeds.get(nodeId);
        const memberLanes = lanes.filter(row => row.nodeId === nodeId);
        const memberReviews = reviews.filter(row => row.nodeId === nodeId);
        return (
          <section className="mt-3 rounded border border-border px-4 py-3" key={nodeId} aria-label={nodeId}
            ref={nodeId === target ? targetSection : undefined}>
            <h3 className="m-0 break-words text-step-0 font-semibold">{nodeId}</h3>
            <ul className="m-0 list-none divide-y divide-border p-0">
              {feed === undefined ? <li className="py-3 text-ink-2">Member feed unknown</li> : <ServiceRow reading={feed} clock={clock} machineFeed={machineFeeds.find(machineFeed => machineFeed.machine === nodeId)} />}
              {memberDisks(snapshot, nodeId).map(row => <DiskLine key={row.use} reading={row} clock={clock} />)}
              {memberLanes.map(row => <LaneSeat key={row.agent} reading={row} clock={clock} />)}
              {memberReviews.map(row => <ReviewSeat key={row.seat} reading={row} clock={clock} />)}
            </ul>
            {memberLanes.length + memberReviews.length === 0 && <p className="text-ink-2">Credential readings unavailable</p>}
          </section>
        );
  };
  return (
    <>
      {hash !== "" && target === undefined && <p className="m-0 text-ink-2" role="status">No health section for {hash}</p>}
      <section aria-labelledby={servicesHeadingId} ref={servicesSection}>
        <h2 className="m-0 text-step-1 font-semibold" id={servicesHeadingId}>Services</h2>
        <ul className="m-0 list-none divide-y divide-border p-0">
          {services.map(row => <ServiceRow key={`${row.kind}:${row.nodeId}:${row.route ?? ""}`} reading={row} clock={clock} keyFailure={keyFailureFor(row)}
            keysUnchecked={snapshot.gatewayKeyFailures === undefined && row.kind === "inference-gateway" && row.state !== "disabled"} />)}
          {unplaced.map(failure => (
            <li className="min-w-0 py-3" key={`keys:${failure.balancer}`}>
              <span className="font-medium">Inference gateway</span>
              <p className="m-0 break-words text-step--1 text-ink-2">{failure.nodeId} · {failure.balancer}</p>
              <KeyFailureLine failure={failure} />
            </li>
          ))}
        </ul>
      </section>
      {host.length > 0 && (
        <section aria-labelledby={hostHeadingId}>
          {heading(hostHeadingId, "Host")}
          {host.map(memberCard)}
        </section>
      )}
      {(others.length > 0 || host.length === 0) && (
        <section aria-labelledby={membersHeadingId}>
          {heading(membersHeadingId, "Members")}
          {selected.length === 0 && <p className="text-ink-2">{filter === undefined ? "No member readings" : "Member unavailable"}</p>}
          {others.map(memberCard)}
        </section>
      )}
      <p className="m-0 text-step--1 text-ink-2">Assisted sign-in is unavailable on this fleet.</p>
      {target !== undefined && <div aria-hidden="true" className="-mt-6" ref={scrollTail} />}
    </>
  );
}

const pageStates = {
  loading: "Loading Fleet Health", unavailable: "Fleet Health unavailable",
  denied: "Operator access required",
};

export function FleetHealthPage(): React.JSX.Element {
  const { fleetHealth } = useRouteContext({ from: healthRoute });
  const { member } = useSearch({ from: healthRoute });
  const auth = useOptionalAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const fleet = useFleetSnapshot();
  const reading = useSyncExternalStore(fleetHealth?.subscribe ?? subscribeUnavailable, fleetHealth?.read ?? readUnavailable);
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    if (fleetHealth === undefined) return;
    const deactivate = fleetHealth.activate();
    const refresh = () => {
      if (document.visibilityState === "visible") fleetHealth.refresh();
    };
    const updateAge = () => setNow(performance.now());
    const polling = window.setInterval(refresh, refreshIntervalMs);
    const ages = window.setInterval(updateAge, ageIntervalMs);
    const stopWake = listenForPageWake(() => {
      refresh();
      updateAge();
    });
    return () => {
      window.clearInterval(polling);
      window.clearInterval(ages);
      stopWake();
      deactivate();
    };
  }, [fleetHealth]);

  if (fleet.data?.transport.state === "unauthenticated") {
    return (
      <UnauthenticatedState reason={fleet.data.transport.reason} onSignInAgain={() => {
        void navigate({ to: "/login", search: { redirect: loginRedirectTarget(location.href) }, replace: true })
          .then(() => auth?.forgetToken?.());
      }} />
    );
  }

  const clock = reading.kind === "ready"
    ? healthClock(reading.value.readings, reading.requestedAt, now, reading.connected) : undefined;

  return (
    <Shell backToAgents railless rememberCenterScroll={location.hash === ""} center={(
      <div className="mx-auto grid w-full max-w-5xl grid-cols-[minmax(0,1fr)] gap-6 px-5 py-8 sm:px-8">
        <header className="flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4">
          <h1 className="m-0 text-step-3 font-semibold tracking-tight">Fleet Health</h1>
          <Button type="button" variant="outline" onClick={fleetHealth?.refresh}
            disabled={fleetHealth === undefined || reading.kind === "denied"}>Refresh</Button>
        </header>
        {auth?.hostMode === "local" ? <NeedsWebAddress feature="Second computer" /> : null}
        {reading.kind === "ready" && clock !== undefined ? (
          <>
            {!clock.hostCurrent && <p className="m-0 text-caution" role="status">Waiting for a fresh host reply</p>}
            <HealthSnapshot snapshot={reading.value} clock={clock} member={member} hash={location.hash} machineFeeds={fleet.data?.feeds ?? []} />
          </>
        ) : reading.kind !== "ready" && <p role="status">{pageStates[reading.kind]}</p>}
      </div>
    )} />
  );
}
