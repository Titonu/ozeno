import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  confirmOwnResets,
  fetchMe,
  fetchOwnResets,
  fetchProposals,
  fetchWorkspace,
  logout,
  pushServer,
  setScope,
  setSignedOutHandler,
  type MeResponse,
  type Scope,
  type WorkspaceDto,
} from "./api";
import { dropAddress, leadsNowhere, leaveProposal, readProposalAddress, resolveAddress, sameAddress, showProposal, startOnAddress } from "./address";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { Account } from "./Account";
import { mayOpen, Menu, WORKSPACES, type Workspace, type WorkspaceId } from "./Menu";
import { demoPerson } from "./demo";
import { endOnSignOut, tappedAddress, thisBrowser } from "./push";
import { inTopBar, isPhone, syncThemeColour, usePhone, usePreference, useWide, type LayoutMode } from "./preferences";
import { RECORD_WORKSPACE, type RecordKind, type RecordTarget } from "./records";
import { Accounting } from "./screens/Accounting";
import { Agents } from "./screens/Agents";
import { Approvals, CannotOpenProposal } from "./screens/Approvals";
import { Contacts } from "./screens/Contacts";
import { Inventory } from "./screens/Inventory";
import { LinkPage, readLink } from "./screens/LinkPage";
import { DemoBand, SignIn, WaitingNotice } from "./screens/Demo";
import { Members } from "./screens/Members";
import { NotificationOffer, NotificationSettings } from "./screens/Notifications";
import { ResetList, ResetNotice } from "./screens/PasswordResets";
import { Purchasing } from "./screens/Purchasing";
import { Reports } from "./screens/Reports";
import { Sales } from "./screens/Sales";
import { Settings } from "./screens/Settings";
import { Setup } from "./screens/Setup";
import type { ActionProps, Message, MovedProps, RecordLinks } from "./screens/shared";
import { Today } from "./screens/Today";
import { NO_PROPOSALS, openingRecord, waitingCount } from "./shell";
import { inWords } from "./status";
import { usePush } from "./usePush";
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
  useEffect(syncThemeColour, [theme]);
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
  const phone = usePhone();
  /** The proposal the address names (specs/phone.spec.md §4). The address is where the chosen proposal is kept. */
  const [address, setAddress] = useState(() => {
    startOnAddress(window, isPhone());
    return readProposalAddress(window.location.hash);
  });
  /** True while the address itself asked for the proposal: the app started on it, or the browser moved to it. */
  const [arrived, setArrived] = useState(address !== null);
  /** The proposal of the address that turned out not to be there for this person. */
  const [unopenable, setUnopenable] = useState<string | null>(null);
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
    const onAddress = () => {
      setLink(readLink(window.location.hash));
      const next = readProposalAddress(window.location.hash);
      setAddress((held) => (sameAddress(held, next) ? held : next));
      setArrived(next !== null);
    };
    // Back and Forward between the list and a proposal say `popstate`; an address typed or followed says `hashchange`.
    window.addEventListener("hashchange", onAddress);
    window.addEventListener("popstate", onAddress);
    return () => {
      window.removeEventListener("hashchange", onAddress);
      window.removeEventListener("popstate", onAddress);
    };
  }, []);

  // A tapped notification brings this window to the front and says where to go.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      return;
    }
    const onTap = (event: MessageEvent<unknown>) => {
      const tapped = tappedAddress(event.data);
      if (tapped !== null) {
        window.location.hash = tapped;
      }
    };
    navigator.serviceWorker.addEventListener("message", onTap);
    return () => navigator.serviceWorker.removeEventListener("message", onTap);
  }, []);

  // The demo site sends none, and its visitors share nothing that could ring.
  const push = usePush(me === null || demoPerson(me) !== null ? undefined : me.user.id, me !== null && me.memberships.length > 0, scope);

  /** Takes the proposal out of the address, for a person who goes somewhere else. */
  const forgetProposal = useCallback(() => {
    dropAddress(window);
    setAddress(null);
    setArrived(false);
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
      // Whoever signs in did not pick the proposal an address still names, so it counts as asked for by the address.
      setArrived(readProposalAddress(window.location.hash) !== null);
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
    forgetProposal();
    setTarget(null);
    setActive(id);
    setVisit((count) => count + 1);
    setMessage(null);
    headingNext.current = menuOpen;
    setMenuOpen(false);
    void loadProposals();
  };

  /** The person chose a proposal: the address says so from now on. */
  const chooseProposal = (proposalId: string) => {
    if (scope === undefined) {
      return;
    }
    const next = { ...scope, proposalId };
    showProposal(window, next, phone);
    setAddress(next);
    setArrived(false);
  };

  /** From a proposal back to the list. */
  const closeProposal = () => {
    // After a step back the browser reports the new address itself.
    if (!leaveProposal(window)) {
      setAddress(null);
      setArrived(false);
    }
  };

  const mayOpenRecord = (kind: RecordKind) => visible(WORKSPACES.find((w) => w.id === RECORD_WORKSPACE[kind])!);

  /** Opens a record's own page from any other page. Nothing in the address changes, as with `openPage`. */
  const openRecord = (kind: RecordKind, id: string) => {
    if (!mayOpenRecord(kind)) {
      return;
    }
    const opening = openingRecord(kind, active);
    if (kind === "proposal") {
      chooseProposal(id);
      setTarget(null);
    } else {
      forgetProposal();
      setTarget({ kind, id });
    }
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
    // The next person to sign in on this device is not sent to this one's proposal.
    forgetProposal();
    // While there is still a session to end them with.
    if (me !== null && demoPerson(me) === null) {
      await endOnSignOut(thisBrowser, pushServer);
    }
    await logout().catch(() => undefined);
    signOutLocally();
  };

  useEffect(() => {
    if (me !== null && !visible(activeWorkspace)) {
      setActive("today");
    }
  }, [me, scope, activeWorkspace]);

  const approvalsPage = WORKSPACES.find((w) => w.id === "approvals")!;
  const resolved = me === null ? ({ kind: "none" } as const) : resolveAddress(address, me.memberships);
  const addressed = resolved.kind === "open" ? resolved : null;
  const addressedTenant = addressed?.membership.tenantId;
  const addressedCompany = addressed?.membership.companyId;

  // An address chooses its company and opens Approvals. It runs when the address or the person changes, not
  // when the company does, so choosing another company afterwards is not undone.
  useEffect(() => {
    if (me === null || address === null) {
      return;
    }
    if (addressedTenant !== undefined && addressedCompany !== undefined && (scope?.tenantId !== addressedTenant || scope.companyId !== addressedCompany)) {
      chooseScope({ tenantId: addressedTenant, companyId: addressedCompany });
    }
    // Also for an address that leads nowhere: Back from it then shows the list, as from any proposal.
    setActive("approvals");
    setMessage(null);
    setMenuOpen(false);
  }, [me, address, addressedTenant, addressedCompany]);

  useEffect(() => setUnopenable(null), [address]);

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
    // As after signing out: the next person is not sent to the proposal this one had open.
    forgetProposal();
    setBusy(false);
    setAuthChecked(false);
    headingNext.current = true;
    await loadSession();
    setMessage((held) => held ?? { title: said, ...(unfinished ? { detail: "Something was still being saved, and may not have been. Check it before you do it again." } : {}) });
  };

  const inAddressedCompany = addressed !== null && scope?.tenantId === addressed.membership.tenantId && scope.companyId === addressed.membership.companyId;
  /** One page for every address that leads nowhere for this person. */
  const cannotOpen = leadsNowhere(resolved, {
    mayApprove: addressed !== null && mayOpen(approvalsPage, (permission) => addressed.membership.permissions.includes(permission)),
    unopenable,
    // The list of companies is read at sign-in, so the server may know that this person has left one.
    refused: inAddressedCompany && accessDenied,
  });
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
        forgetProposal();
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
              {...(person === null ? { resets: <ResetList key={me.user.id} read={fetchOwnResets} /> } : {})}
              {...(push !== null && currentMembership !== undefined && (visible(approvalsPage) || push.on || push.others.length > 0)
                ? { notifications: <NotificationSettings push={push} companyName={currentMembership.companyName} /> }
                : {})}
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
          <ResetNotice key={me.user.id} notices={me.resetNotices} confirm={confirmOwnResets} />
          {message !== null && <Notice {...message} onDismiss={() => setMessage(null)} />}
          {cannotOpen ? (
            <CannotOpenProposal onApprovals={() => openPage(visible(approvalsPage) ? "approvals" : "today")} />
          ) : company !== null ? (
            <>
              {active === "today" && waiting !== "" && (
                <Notice
                  state="proposed"
                  title={waiting === "1" ? "1 proposal waits for your decision" : `${waiting} proposals wait for your decision`}
                  detail="Open Approvals to check what would change."
                  action={{ label: "Open Approvals", onClick: () => openPage("approvals") }}
                />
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
                <Approvals
                  key={companyKey}
                  workspace={company}
                  {...proposals}
                  chosen={inAddressedCompany ? addressed.proposalId : null}
                  arrived={arrived}
                  phone={phone}
                  {...(currentMembership === undefined ? {} : { companyName: currentMembership.companyName })}
                  {...(push === null ? {} : { offer: <NotificationOffer push={push} phone={phone} /> })}
                  onChoose={chooseProposal}
                  onClose={closeProposal}
                  onCannotOpen={setUnopenable}
                  onMessage={say}
                  onSaved={showSaved}
                  onStale={loadProposals}
                />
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
