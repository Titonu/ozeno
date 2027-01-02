import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  fetchDashboard,
  fetchMe,
  fetchProposals,
  logout,
  setScope,
  withDefaults,
  type DashboardData,
  type MeResponse,
  type ProposalsResponse,
  type Scope,
} from "./api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { Account } from "./Account";
import { mayOpen, Menu, WORKSPACES, type Workspace, type WorkspaceId } from "./Menu";
import { inTopBar, usePreference, useWide, type LayoutMode } from "./preferences";
import { holdsRecord, RECORD_WORKSPACE, type RecordKind, type RecordTarget } from "./records";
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
import type { Message, ScreenProps } from "./screens/shared";
import { Today } from "./screens/Today";
import { inWords } from "./status";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";

/** The screens that need only the company's data. The others load their own. */
const SCREENS: Partial<Record<WorkspaceId, ComponentType<ScreenProps>>> = { accounting: Accounting, sales: Sales, inventory: Inventory, purchasing: Purchasing, contacts: Contacts, reports: Reports, settings: Settings };

const NO_PROPOSALS: ProposalsResponse = { proposals: [], more: false };

const stopped = (title: string): Message => ({ state: "stopped", title });

export function App() {
  const [theme, setTheme] = usePreference<ThemeMode>("theme");
  const [density, setDensity] = usePreference<GridDensity>("density");
  const [layout, setLayout] = usePreference<LayoutMode>("layout");
  /** In the row of pages the company choice has no room, so it is in the account panel. Anywhere else the menu is the same in both layouts. */
  const topBar = inTopBar(layout, useWide());
  const [active, setActive] = useState<WorkspaceId>("today");
  const [data, setData] = useState<DashboardData | null>(null);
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
  useEffect(() => {
    if (headingNext.current) {
      headingNext.current = false;
      const heading = document.querySelector<HTMLElement>(".oz-content h1");
      if (heading !== null) {
        heading.tabIndex = -1;
        heading.focus();
      }
    }
  }, [visit]);

  useEffect(() => {
    const onHashChange = () => setLink(readLink(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const chooseScope = useCallback((next: Scope | undefined) => {
    // Never show one company's figures under another company's name, also when an answer comes late.
    latestLoad.current += 1;
    setData(null);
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

  /** Resolves to false when the page does not show fresh data afterwards. */
  const loadAll = useCallback(async (): Promise<boolean> => {
    latestLoad.current += 1;
    const load = latestLoad.current;
    setLoadFailed(false);
    try {
      const [dash, proposed] = await Promise.all([fetchDashboard(), fetchProposals()]);
      if (load !== latestLoad.current) {
        return false;
      }
      setData(withDefaults(dash));
      setProposals(proposed);
      setAccessDenied(false);
      return true;
    } catch (err) {
      if (load !== latestLoad.current) {
        return false;
      }
      if (err instanceof ApiError && err.status === 401) {
        signOutLocally();
        return false;
      }
      if (err instanceof ApiError && err.status === 403) {
        setData(null);
        setAccessDenied(true);
        return false;
      }
      setLoadFailed(true);
      setMessage(stopped(errorText(err, UNREACHABLE)));
      return false;
    }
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
      void loadAll();
    }
  }, [me, scope, loadAll]);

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
    const fresh = await loadAll();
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
      setMessage(stopped(errorText(err, ACTION_UNCERTAIN)));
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

  const openPage = (id: WorkspaceId) => {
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
    const held = data !== null && holdsRecord(data, next);
    setTarget({ ...next, checked: held });
    setActive(RECORD_WORKSPACE[kind]);
    setVisit((count) => count + 1);
    setMessage(null);
    headingNext.current = true;
    setMenuOpen(false);
    if (held) {
      void refreshProposals();
      return;
    }
    // It may be newer than the data on screen: look once more before saying it is gone.
    void loadAll().then((fresh) => {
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
  const waiting = proposals.proposals.filter((proposal) => proposal.status === "pending").length;
  const waitingCount = `${waiting}${proposals.more && waiting === proposals.proposals.length ? "+" : ""}`;
  const company = `${scope?.tenantId}|${scope?.companyId}`;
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
          {data !== null ? (
            <>
              {active === "today" && waiting > 0 && (
                <Notice state="proposed" title={waiting === 1 ? "1 proposal waits for your decision" : `${waitingCount} proposals wait for your decision`} detail="Open Approvals to check what would change." />
              )}
              {active === "today" && data.needsSetup ? (
                <Setup key={company} can={can} onSaved={screenProps.onSaved} />
              ) : active === "today" ? (
                <Today key={`${company}|${visit}`} data={data} {...screenProps} open={openPage} />
              ) : (
                Screen !== undefined && <Screen key={`${company}|${visit}`} data={data} {...screenProps} />
              )}
              {active === "approvals" && <Approvals key={`${company}|${target?.kind === "proposal" ? target.id : ""}`} {...(target?.kind === "proposal" ? { opened: target.id } : {})} data={data} list={proposals} onMessage={setMessage} onSaved={showSaved} onStale={refreshProposals} />}
              {active === "agents" && <Agents key={company} onError={showError} onDone={showDone} />}
              {active === "members" && <Members key={company} onError={showError} onDone={showDone} />}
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
                  void loadAll();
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
