import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  fetchMe,
  fetchProposals,
  fetchWorkspace,
  logout,
  setScope,
  setSignedOutHandler,
  type MeResponse,
  type Scope,
  type WorkspaceDto,
} from "./api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { Account } from "./Account";
import { mayOpen, Menu, WORKSPACES, type Workspace, type WorkspaceId } from "./Menu";
import { demoPerson } from "./demo";
import { inTopBar, usePreference, useWide, type LayoutMode } from "./preferences";
import { RECORD_WORKSPACE, type RecordKind, type RecordTarget } from "./records";
import { Accounting } from "./screens/Accounting";
import { Agents } from "./screens/Agents";
import { Approvals } from "./screens/Approvals";
import { Contacts } from "./screens/Contacts";
import { Inventory } from "./screens/Inventory";
import { LinkPage, readLink } from "./screens/LinkPage";
import { DemoBand, SignIn, WaitingNotice } from "./screens/Demo";
import { Members } from "./screens/Members";
import { Purchasing } from "./screens/Purchasing";
import { Reports } from "./screens/Reports";
import { Sales } from "./screens/Sales";
import { Settings } from "./screens/Settings";
import { Setup } from "./screens/Setup";
import type { ActionProps, Message, MovedProps, RecordLinks } from "./screens/shared";
import { Today } from "./screens/Today";
import { NO_PROPOSALS, openingRecord, waitingCount } from "./shell";
import { inWords } from "./status";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";

/** The screens that take the workspace and load their own sections. Approvals is handed the proposals instead. */
const MOVED: Partial<Record<WorkspaceId, ComponentType<MovedProps & RecordLinks & ActionProps>>> = { accounting: Accounting, sales: Sales, inventory: Inventory, purchasing: Purchasing, contacts: Contacts, reports: Reports, settings: Settings };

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
  const [proposals, setProposals] = useState(NO_PROPOSALS);
  const [busy, setBusy] = useState(false);
  /** Changes on every click in the menu, so choosing a page again leaves an open form. */
  const [visit, setVisit] = useState(0);
  /** The record another page asked for. Its page loads it. */
  const [target, setTarget] = useState<RecordTarget | null>(null);
  const [link, setLink] = useState(() => readLink(window.location.hash));
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [scope, setScopeState] = useState<Scope | undefined>(undefined);
  const [accessDenied, setAccessDenied] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const latestLoad = useRef(0);
  /** The proposals are also read without the workspace, so they count their own loads. */
  const latestProposals = useRef(0);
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
  // A page that waits for the workspace has no heading yet, so this looks again when it arrives.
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
  useEffect(focusHeading, [focusHeading, visit, company]);

  useEffect(() => {
    const onHashChange = () => setLink(readLink(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const chooseScope = useCallback((next: Scope | undefined) => {
    // Never show one company's figures under another company's name, also when an answer comes late.
    latestLoad.current += 1;
    setCompany(null);
    latestProposals.current += 1;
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

  /** A failed load keeps the list of an earlier one, and says that it failed. Resolves to false then. */
  const loadProposals = useCallback(async (): Promise<boolean> => {
    latestProposals.current += 1;
    const load = latestProposals.current;
    try {
      const list = await fetchProposals();
      if (load === latestProposals.current) {
        setProposals({ list, failure: null });
      }
      return true;
    } catch (error) {
      // A 401 has signed the person out already, which makes this load an old one.
      if (load === latestProposals.current) {
        setProposals((held) => ({ list: held.list, failure: { error } }));
      }
      return false;
    }
  }, []);

  /** Loads the workspace and the proposals. Resolves to false when they are not fresh afterwards. */
  const loadCompany = useCallback(async (): Promise<boolean> => {
    latestLoad.current += 1;
    const load = latestLoad.current;
    setLoadFailed(false);
    try {
      // The proposals are their own section: without them the pages still open, with the list as it was.
      const [workspace, proposed] = await Promise.all([fetchWorkspace(), loadProposals()]);
      if (load !== latestLoad.current) {
        return false;
      }
      setCompany(workspace);
      setAccessDenied(false);
      return proposed;
    } catch (err) {
      if (load !== latestLoad.current) {
        return false;
      }
      if (err instanceof ApiError && err.status === 401) {
        signOutLocally();
      } else if (err instanceof ApiError && err.status === 403) {
        setCompany(null);
        setAccessDenied(true);
      } else {
        setMessage(stopped(errorText(err, UNREACHABLE)));
        setLoadFailed(true);
      }
      return false;
    }
  }, [signOutLocally, loadProposals]);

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

  useEffect(() => {
    if (me === null || scope === undefined) {
      return;
    }
    // Agents submit at any time, so the list is read again when a person comes back to the page.
    const onFocus = () => void loadProposals();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [me, scope, loadProposals]);

  /** What began as one person is not reported to the next one (`showChanged`). */
  const latestMe = useRef(me);
  latestMe.current = me;
  const say = useCallback((next: Message | null) => {
    if (latestMe.current === me) {
      setMessage(next);
    }
  }, [me]);

  /** Reloads the data after something was saved, then says what was done. */
  const showSaved = async (done: string, posts: boolean) => {
    if (latestMe.current !== me) {
      return;
    }
    setVersion((count) => count + 1);
    const fresh = await loadCompany();
    say({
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
        say(stopped(errorText(err, ACTION_UNCERTAIN)));
      }
    } finally {
      setBusy(false);
    }
  };

  // Stable identities: Members reloads whenever these change.
  const showError = useCallback((title: string) => say(stopped(title)), [say]);
  const showDone = useCallback((title: string) => say({ title }), [say]);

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
    void loadProposals();
  };

  const mayOpenRecord = (kind: RecordKind) => visible(WORKSPACES.find((w) => w.id === RECORD_WORKSPACE[kind])!);

  /** Opens a record's own page from any other page. Nothing in the address changes, as with `openPage`. */
  const openRecord = (kind: RecordKind, id: string) => {
    if (!mayOpenRecord(kind)) {
      return;
    }
    const opening = openingRecord(kind, active);
    setTarget({ kind, id });
    if (opening.startsAgain) {
      setVisit((count) => count + 1);
    }
    setActive(opening.page);
    setMessage(null);
    headingNext.current = true;
    setMenuOpen(false);
    void loadProposals();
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
    return (
      <main className="oz-auth">
        <WaitingNotice />
        Loading…
      </main>
    );
  }
  if (me === null) {
    return <SignIn onSignedIn={() => void loadSession()} />;
  }

  const person = demoPerson(me);
  /** Another session is open in this browser: nothing of the last one stays on screen. */
  const showChanged = async (said: string, unfinished: boolean) => {
    signOutLocally();
    setBusy(false);
    setAuthChecked(false);
    headingNext.current = true;
    await loadSession();
    setMessage((held) => held ?? { title: said, ...(unfinished ? { detail: "Something was still being saved, and may not have been. Check it before you do it again." } : {}) });
  };

  const Moved = MOVED[active];
  const waiting = waitingCount(proposals.list);
  const companyKey = `${scope?.tenantId}|${scope?.companyId}`;
  const screenProps = { can, busy, run: (done: string, action: () => Promise<unknown>, posts = false) => void runAction(done, action, posts), onSaved: (done: string, posts = false) => showSaved(done, posts) };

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
            {waiting !== "" && (
              <>
                <span className="oz-sr">, </span>
                <span className="tabular-nums">{waiting}</span>
                <span className="oz-sr"> waiting</span>
              </>
            )}
          </button>
        </div>
        <div id="oz-side-body" className="oz-side-body">
          <Menu can={can} active={active} waiting={waiting} onOpen={openPage} />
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
        {person !== null && <DemoBand key={`${companyKey}|${person}`} person={person} onChanged={(said, unfinished) => void showChanged(said, unfinished)} />}
        <main className="oz-content">
          <WaitingNotice />
          {message !== null && <Notice {...message} onDismiss={() => setMessage(null)} />}
          {company !== null ? (
            <>
              {active === "today" && waiting !== "" && (
                <Notice state="proposed" title={waiting === "1" ? "1 proposal waits for your decision" : `${waiting} proposals wait for your decision`} detail="Open Approvals to check what would change." />
              )}
              {active === "today" && company.needsSetup ? (
                <Setup key={companyKey} can={can} onSaved={screenProps.onSaved} />
              ) : active === "today" ? (
                <Today key={`${companyKey}|${visit}`} workspace={company} version={version} can={can} onSaved={screenProps.onSaved} open={openPage} />
              ) : (
                Moved !== undefined && (
                  <Moved key={`${companyKey}|${visit}`} workspace={company} version={version} {...screenProps} openRecord={openRecord} mayOpenRecord={mayOpenRecord} onRecordShown={focusHeading} {...(target === null ? {} : { target })} />
                )
              )}
              {active === "approvals" && (
                <Approvals key={`${companyKey}|${target?.kind === "proposal" ? target.id : ""}`} {...(target?.kind === "proposal" ? { opened: target.id } : {})} workspace={company} {...proposals} onMessage={say} onSaved={showSaved} onStale={loadProposals} />
              )}
              {active === "agents" && <Agents key={companyKey} onError={showError} onDone={showDone} />}
              {active === "members" && <Members key={companyKey} demo={person !== null} onError={showError} onDone={showDone} />}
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
