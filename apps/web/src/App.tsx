import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  fetchDashboard,
  fetchMe,
  fetchProposals,
  fetchWorkspace,
  logout,
  setScope,
  setSignedOutHandler,
  withDefaults,
  type DashboardData,
  type MeResponse,
  type ProposalsResponse,
  type Scope,
  type WorkspaceDto,
} from "./api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { Account } from "./Account";
import { mayOpen, Menu, WORKSPACES, type Workspace, type WorkspaceId } from "./Menu";
import { inTopBar, usePreference, useWide, type LayoutMode } from "./preferences";
import { holdsRecord, loadsItself, RECORD_WORKSPACE, type RecordKind, type RecordTarget } from "./records";
import { Accounting } from "./screens/Accounting";
import { Agents } from "./screens/Agents";
import { Approvals } from "./screens/Approvals";
import { Contacts } from "./screens/Contacts";
import { Inventory } from "./screens/Inventory";
import { LinkPage, readLink } from "./screens/LinkPage";
import { Login } from "./screens/Login";
import { Members } from "./screens/Members";
import { Purchasing } from "./screens/Purchasing";
import { Reports } from "./screens/Reports";
import { Sales } from "./screens/Sales";
import { Settings } from "./screens/Settings";
import { Setup } from "./screens/Setup";
import type { Message, MovedProps, RecordLinks, ScreenProps } from "./screens/shared";
import { Today } from "./screens/Today";
import { needsDashboard } from "./shell";
import { inWords } from "./status";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";

/** The screens that read the dashboard. */
const SCREENS: Partial<Record<WorkspaceId, ComponentType<ScreenProps>>> = { sales: Sales, inventory: Inventory, purchasing: Purchasing };
/** The screens that load their own sections, from the workspace on. */
const MOVED: Partial<Record<WorkspaceId, ComponentType<MovedProps & RecordLinks>>> = { accounting: Accounting, contacts: Contacts, reports: Reports, settings: Settings };

const NO_PROPOSALS: ProposalsResponse = { proposals: [], more: false };

const stopped = (title: string): Message => ({ state: "stopped", title });

export function App() {
  const [theme, setTheme] = usePreference<ThemeMode>("theme");
  const [density, setDensity] = usePreference<GridDensity>("density");
  const [layout, setLayout] = usePreference<LayoutMode>("layout");
  /** In the row of pages the company choice has no room, so it is in the account panel. Anywhere else the menu is the same in both layouts. */
  const topBar = inTopBar(layout, useWide());
  const [active, setActive] = useState<WorkspaceId>("today");
  const [company, setCompany] = useState<WorkspaceDto | null>(null);
  /** Goes up after every save. */
  const [version, setVersion] = useState(0);
  /** The dashboard, for the pages that still read it. Loaded when one of them is opened. */
  const [data, setData] = useState<DashboardData | null>(null);
  const [dashboardFailed, setDashboardFailed] = useState(false);
  const [proposals, setProposals] = useState(NO_PROPOSALS);
  const [busy, setBusy] = useState(false);
  /** Changes on every click in the menu, so choosing a page again leaves an open form. */
  const [visit, setVisit] = useState(0);
  /** The record another page asked for. `checked` once the data was loaded again to look for it. */
  const [target, setTarget] = useState<(RecordTarget & { readonly checked: boolean }) | null>(null);
  const [link, setLink] = useState(() => readLink(window.location.hash));
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [scope, setScopeState] = useState<Scope | undefined>(undefined);
  const [accessDenied, setAccessDenied] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const latestLoad = useRef(0);
  const latestDashboard = useRef(0);
  /** The dashboard request on its way, so that it is not asked for twice. */
  const dashboardAsked = useRef<Promise<boolean> | null>(null);
  /** The page on screen now, for a save that ends after the person moved on. */
  const shownPage = useRef(active);
  shownPage.current = active;
  /** The record asked for last, for an answer that comes after the person moved on. */
  const latestTarget = useRef<RecordTarget | null>(null);
  latestTarget.current = target;
  /** The closed-menu bar of small screens, and of the top layout below 1280px. Where the menu is always there, this stays false. */
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const headingNext = useRef(false);

  // Escape closes the small-screen menu wherever the focus is.
  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        menuButton.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  // A page chosen from the small-screen menu starts at its heading, not at the closed menu.
  // A page that waits for its data has no heading yet, so this looks again when the data arrives.
  // A record that loads by itself calls this when it arrives.
  const focusHeading = useCallback(() => {
    if (headingNext.current) {
      const heading = document.querySelector<HTMLElement>(".oz-content h1");
      if (heading !== null) {
        headingNext.current = false;
        heading.tabIndex = -1;
        heading.focus();
      }
    }
  }, []);
  useEffect(focusHeading, [focusHeading, visit, data, company]);

  useEffect(() => {
    const onHashChange = () => setLink(readLink(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const chooseScope = useCallback((next: Scope | undefined) => {
    // Never show one company's figures under another company's name, also when an answer comes late.
    latestLoad.current += 1;
    latestDashboard.current += 1;
    dashboardAsked.current = null;
    setCompany(null);
    setData(null);
    setDashboardFailed(false);
    setProposals(NO_PROPOSALS);
    // A record that was asked for belongs to the company it was asked in.
    setTarget(null);
    setAccessDenied(false);
    setLoadFailed(false);
    setScope(next);
    setScopeState(next);
  }, []);

  const signOutLocally = useCallback(() => {
    setMe(null);
    setMessage(null);
    setMenuOpen(false);
    chooseScope(undefined);
  }, [chooseScope]);

  /** What a failed load of the workspace or the dashboard has in common. True when nothing more is to be said. */
  const refused = useCallback(
    (err: unknown): boolean => {
      if (err instanceof ApiError && err.status === 401) {
        signOutLocally();
        return true;
      }
      if (err instanceof ApiError && err.status === 403) {
        setCompany(null);
        setData(null);
        setAccessDenied(true);
        return true;
      }
      setMessage(stopped(errorText(err, UNREACHABLE)));
      return false;
    },
    [signOutLocally],
  );

  /** Loads the workspace and the proposals. Resolves to false when they are not fresh afterwards. */
  const loadCompany = useCallback(async (): Promise<boolean> => {
    latestLoad.current += 1;
    const load = latestLoad.current;
    setLoadFailed(false);
    try {
      // The proposals are their own section: without them the pages still open, with the list as it was.
      const [workspace, proposed] = await Promise.all([fetchWorkspace(), fetchProposals().catch((err: unknown) => (err instanceof ApiError && err.status === 401 ? Promise.reject(err) : null))]);
      if (load !== latestLoad.current) {
        return false;
      }
      setCompany(workspace);
      if (proposed !== null) {
        setProposals(proposed);
      }
      setAccessDenied(false);
      return proposed !== null;
    } catch (err) {
      if (load === latestLoad.current && !refused(err)) {
        setLoadFailed(true);
      }
      return false;
    }
  }, [refused]);

  /** Always asks anew, and overtakes a request on its way. Resolves to false when the data is not fresh afterwards. */
  const loadDashboard = useCallback((): Promise<boolean> => {
    latestDashboard.current += 1;
    const load = latestDashboard.current;
    setDashboardFailed(false);
    const asked = fetchDashboard().then(
      (dash) => {
        if (load !== latestDashboard.current) {
          return false;
        }
        dashboardAsked.current = null;
        setData(withDefaults(dash));
        return true;
      },
      (err: unknown) => {
        if (load === latestDashboard.current) {
          dashboardAsked.current = null;
          if (!refused(err)) {
            setDashboardFailed(true);
          }
        }
        return false;
      },
    );
    dashboardAsked.current = asked;
    return asked;
  }, [refused]);

  useEffect(() => {
    setSignedOutHandler(signOutLocally);
    return () => setSignedOutHandler(undefined);
  }, [signOutLocally]);

  const loadSession = useCallback(async () => {
    try {
      const session = await fetchMe();
      setMe(session);
      const first = session.memberships[0];
      chooseScope(first === undefined ? undefined : { tenantId: first.tenantId, companyId: first.companyId });
    } catch (err) {
      setMe(null);
      if (!(err instanceof ApiError && err.status === 401)) {
        setMessage(stopped(errorText(err, UNREACHABLE)));
      }
    } finally {
      setAuthChecked(true);
    }
  }, [chooseScope]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    if (me !== null && scope !== undefined) {
      void loadCompany();
    }
  }, [me, scope, loadCompany]);

  /** Agents submit at any time, so the list is read again when a person comes back to the page. */
  const refreshProposals = useCallback(async () => {
    const load = latestLoad.current;
    try {
      const latest = await fetchProposals();
      if (load === latestLoad.current) {
        setProposals(latest);
      }
    } catch {
      // The list on screen stays. Opening or deciding a proposal reports its own errors.
    }
  }, []);

  useEffect(() => {
    if (me === null || scope === undefined) {
      return;
    }
    const onFocus = () => void refreshProposals();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [me, scope, refreshProposals]);

  /** Reloads the data after something was saved, then says what was done. */
  const showSaved = async (done: string, posts: boolean) => {
    setVersion((count) => count + 1);
    const onScreen = needsDashboard(shownPage.current);
    if (!onScreen) {
      // No page shows it, and it is old now: it loads again when a page needs it.
      latestDashboard.current += 1;
      dashboardAsked.current = null;
      setData(null);
      setDashboardFailed(false);
    }
    const loaded = await Promise.all([loadCompany(), onScreen ? loadDashboard() : true]);
    const fresh = loaded.every(Boolean);
    setMessage({
      title: done,
      ...(posts ? { state: "posted" } : {}),
      ...(fresh ? {} : { detail: "This page could not be refreshed, so it may show old figures. Reload it before you do anything else." }),
    });
  };

  const runAction = async (done: string, action: () => Promise<unknown>, posts: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      await showSaved(done, posts);
    } catch (err) {
      // A session that is over has signed the person out already.
      if (!(err instanceof ApiError && err.status === 401)) {
        setMessage(stopped(errorText(err, ACTION_UNCERTAIN)));
      }
    } finally {
      setBusy(false);
    }
  };

  // Stable identities: Members reloads whenever these change.
  const showError = useCallback((title: string) => setMessage(stopped(title)), []);
  const showDone = useCallback((title: string) => setMessage({ title }), []);

  const activeWorkspace = WORKSPACES.find((w) => w.id === active)!;
  const currentMembership = me?.memberships.find(
    (m) => scope !== undefined && m.tenantId === scope.tenantId && m.companyId === scope.companyId,
  );
  const can = (permission: string) => currentMembership?.permissions.includes(permission) ?? false;
  const visible = (workspace: Workspace) => mayOpen(workspace, can);
  const scopeIndex =
    me === null || scope === undefined
      ? -1
      : me.memberships.findIndex((m) => m.tenantId === scope.tenantId && m.companyId === scope.companyId);

  // Only a page that still reads the dashboard asks for it.
  const wantsDashboard = me !== null && scope !== undefined && needsDashboard(active) && visible(activeWorkspace) && data === null && !dashboardFailed && !accessDenied;
  useEffect(() => {
    if (wantsDashboard && dashboardAsked.current === null) {
      void loadDashboard();
    }
  }, [wantsDashboard, scope, loadDashboard]);

  const openPage = (id: WorkspaceId) => {
    // Choosing a page again after a failure tries again.
    setDashboardFailed(false);
    setTarget(null);
    setActive(id);
    setVisit((count) => count + 1);
    setMessage(null);
    headingNext.current = menuOpen;
    setMenuOpen(false);
    void refreshProposals();
  };

  const mayOpenRecord = (kind: RecordKind) => visible(WORKSPACES.find((w) => w.id === RECORD_WORKSPACE[kind])!);

  /** Opens a record's own page from any other page. Nothing in the address changes, as with `openPage`. */
  const openRecord = (kind: RecordKind, id: string) => {
    if (!mayOpenRecord(kind)) {
      return;
    }
    const next = { kind, id };
    // Such a page looks for its record itself, so the dashboard is neither asked about it nor loaded.
    const itself = loadsItself(kind);
    const held = !itself && data !== null && holdsRecord(data, next);
    setTarget({ ...next, checked: held });
    // Already on that page: it stays as it is, so its lists keep their search and rows for the way back.
    if (!itself || active !== RECORD_WORKSPACE[kind]) {
      setVisit((count) => count + 1);
    }
    setActive(RECORD_WORKSPACE[kind]);
    setMessage(null);
    headingNext.current = true;
    setMenuOpen(false);
    if (itself || held) {
      void refreshProposals();
      return;
    }
    // It may be newer than the data on screen: look once more before saying it is gone.
    void refreshProposals();
    void loadDashboard().then((fresh) => {
      const asked = latestTarget.current;
      // The person may have gone elsewhere meanwhile: then their page is left as it is.
      if (asked?.kind !== kind || asked.id !== id) {
        return;
      }
      if (!fresh) {
        // The data could not be loaded, so nothing is known about the record. The load said why.
        setTarget(null);
        return;
      }
      setTarget({ ...next, checked: true });
      // The screen starts again, now with the record, and the focus goes to its heading.
      headingNext.current = true;
      setVisit((count) => count + 1);
    });
  };

  const handleSignOut = async () => {
    await logout().catch(() => undefined);
    signOutLocally();
  };

  useEffect(() => {
    if (me !== null && !visible(activeWorkspace)) {
      setActive("today");
    }
  }, [me, scope, activeWorkspace]);

  useEffect(() => {
    if (target?.checked === true && data !== null && !holdsRecord(data, target)) {
      setTarget(null);
      setMessage({ state: "attention", title: "This record is no longer available." });
    }
  }, [target, data]);

  if (link !== null) {
    return (
      <LinkPage
        link={link}
        onDone={() => {
          window.history.replaceState(null, "", window.location.pathname);
          setLink(null);
          signOutLocally();
          setAuthChecked(false);
          void loadSession();
        }}
      />
    );
  }

  if (!authChecked) {
    return <main className="oz-auth">Loading…</main>;
  }
  if (me === null) {
    return <Login onSignedIn={() => void loadSession()} />;
  }

  const Screen = SCREENS[active];
  const Moved = MOVED[active];
  const waiting = proposals.proposals.filter((proposal) => proposal.status === "pending").length;
  const waitingCount = `${waiting}${proposals.more && waiting === proposals.proposals.length ? "+" : ""}`;
  const companyKey = `${scope?.tenantId}|${scope?.companyId}`;
  const screenProps = { can, busy, run: (done: string, action: () => Promise<unknown>, posts = false) => void runAction(done, action, posts), onSaved: (done: string, posts = false) => showSaved(done, posts), openRecord, mayOpenRecord, ...(target === null ? {} : { target }) };

  const companyChoice = (
    <select
      aria-label="Company"
      value={String(scopeIndex)}
      onChange={(e) => {
        const next = me.memberships[Number(e.target.value)];
        setMessage(null);
        chooseScope(next === undefined ? undefined : { tenantId: next.tenantId, companyId: next.companyId });
      }}
    >
      {me.memberships.map((m, index) => (
        <option key={`${m.tenantId}|${m.companyId}`} value={String(index)}>
          {m.companyName}, {inWords(m.role).toLowerCase()}
        </option>
      ))}
    </select>
  );

  return (
    <div className="oz-app">
      <nav
        className={menuOpen ? "oz-side is-open" : "oz-side"}
        aria-label="Main"
      >
        <div className="oz-side-bar">
          <div className="oz-logo" role="img" aria-label="Ozeno" />
          <button ref={menuButton} type="button" className="oz-btn oz-btn--plain oz-menu-toggle" aria-expanded={menuOpen} aria-controls="oz-side-body" onClick={() => setMenuOpen(!menuOpen)}>
            Menu
            {waiting > 0 && (
              <>
                <span className="oz-sr">, </span>
                <span className="tabular-nums">{waitingCount}</span>
                <span className="oz-sr"> waiting</span>
              </>
            )}
          </button>
        </div>
        <div id="oz-side-body" className="oz-side-body">
          <Menu can={can} active={active} waiting={waiting > 0 ? waitingCount : ""} onOpen={openPage} />
          <div className="oz-side-foot">
            {!topBar && companyChoice}
            <Account
              email={me.user.email}
              label={topBar ? (currentMembership?.companyName ?? me.user.email) : me.user.email}
              company={topBar ? companyChoice : undefined}
              density={density}
              theme={theme}
              layout={layout}
              onDensity={setDensity}
              onTheme={setTheme}
              onLayout={setLayout}
              onSignOut={() => void handleSignOut()}
            />
          </div>
        </div>
      </nav>

      <div className="oz-main">
        <main className="oz-content">
          {message !== null && <Notice {...message} onDismiss={() => setMessage(null)} />}
          {company !== null ? (
            <>
              {active === "today" && waiting > 0 && (
                <Notice state="proposed" title={waiting === 1 ? "1 proposal waits for your decision" : `${waitingCount} proposals wait for your decision`} detail="Open Approvals to check what would change." />
              )}
              {active === "today" && company.needsSetup ? (
                <Setup key={companyKey} can={can} onSaved={screenProps.onSaved} />
              ) : active === "today" ? (
                <Today key={`${companyKey}|${visit}`} workspace={company} version={version} can={can} onSaved={screenProps.onSaved} open={openPage} />
              ) : (
                Moved !== undefined && (
                  <Moved key={`${companyKey}|${visit}`} workspace={company} version={version} can={can} onSaved={screenProps.onSaved} openRecord={openRecord} mayOpenRecord={mayOpenRecord} onRecordShown={focusHeading} {...(target === null ? {} : { target })} />
                )
              )}
              {needsDashboard(active) &&
                (data !== null ? (
                  <>
                    {Screen !== undefined && <Screen key={`${companyKey}|${visit}`} data={data} {...screenProps} />}
                    {active === "approvals" && <Approvals key={`${companyKey}|${target?.kind === "proposal" ? target.id : ""}`} {...(target?.kind === "proposal" ? { opened: target.id } : {})} data={data} list={proposals} onMessage={setMessage} onSaved={showSaved} onStale={refreshProposals} />}
                  </>
                ) : dashboardFailed ? (
                  <div>
                    <Button
                      onClick={() => {
                        setMessage(null);
                        void loadDashboard();
                      }}
                    >
                      Try again
                    </Button>
                  </div>
                ) : (
                  <p className="oz-muted">Loading…</p>
                ))}
              {active === "agents" && <Agents key={companyKey} onError={showError} onDone={showDone} />}
              {active === "members" && <Members key={companyKey} onError={showError} onDone={showDone} />}
            </>
          ) : scope === undefined ? (
            <Notice state="attention" title="You do not belong to a company yet" detail="Ask an owner to invite you." />
          ) : accessDenied ? (
            <Notice state="attention" title="You cannot see this company's data" detail="Ask an owner of the company to check your role, or choose another company." />
          ) : loadFailed ? (
            <div>
              <Button
                onClick={() => {
                  setMessage(null);
                  void loadCompany();
                }}
              >
                Try again
              </Button>
            </div>
          ) : (
            <p className="oz-muted">Loading…</p>
          )}
        </main>
      </div>
    </div>
  );
}
