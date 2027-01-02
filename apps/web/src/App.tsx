import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  fetchDashboard,
  fetchMcpTools,
  fetchMe,
  fetchProposals,
  logout,
  setScope,
  withDefaults,
  type DashboardData,
  type MeResponse,
  type McpToolDto,
  type ProposalsResponse,
  type Scope,
} from "./api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { usePreference } from "./preferences";
import { Accounting } from "./screens/Accounting";
import { Agents } from "./screens/Agents";
import { AgentTools } from "./screens/AgentTools";
import { Approvals } from "./screens/Approvals";
import { Contacts } from "./screens/Contacts";
import { Inventory } from "./screens/Inventory";
import { LinkPage, readLink } from "./screens/LinkPage";
import { Login } from "./screens/Login";
import { Members } from "./screens/Members";
import { Purchasing } from "./screens/Purchasing";
import { Sales } from "./screens/Sales";
import { Settings } from "./screens/Settings";
import { Setup } from "./screens/Setup";
import type { Message, ScreenProps } from "./screens/shared";
import { Today } from "./screens/Today";
import { inWords } from "./status";
import { Button } from "./ui/Button";
import { Choice } from "./ui/Choice";
import { Notice } from "./ui/Notice";

type WorkspaceId = "today" | "approvals" | "accounting" | "sales" | "inventory" | "purchasing" | "contacts" | "settings" | "agents" | "agent-tools" | "members";

interface WorkspaceDefinition {
  readonly id: WorkspaceId;
  readonly label: string;
  /** Any one of these permissions lets a person see it; null means any signed-in user. */
  readonly permissions: readonly string[] | null;
  /** The screen, when it needs only the company's data. */
  readonly Screen?: ComponentType<ScreenProps>;
}

/** The menu, in order. */
const WORKSPACES: readonly WorkspaceDefinition[] = [
  { id: "today", label: "Today", permissions: null, Screen: Today },
  // What it takes to run an action, so to approve one. Someone who can only read has nothing to decide.
  { id: "approvals", label: "Approvals", permissions: ["crm:write", "crm:invoice", "purchase:receive", "purchase:write", "inventory:write", "accounting:write"] },
  { id: "accounting", label: "Accounting", permissions: ["accounting:read"], Screen: Accounting },
  { id: "sales", label: "Sales", permissions: ["crm:read"], Screen: Sales },
  { id: "inventory", label: "Inventory", permissions: ["inventory:read"], Screen: Inventory },
  { id: "purchasing", label: "Purchasing", permissions: ["purchase:read"], Screen: Purchasing },
  { id: "contacts", label: "Contacts", permissions: ["crm:read", "purchase:read", "accounting:read"], Screen: Contacts },
  { id: "settings", label: "Settings", permissions: ["accounting:write"], Screen: Settings },
  { id: "agents", label: "Agents", permissions: ["members:manage"] },
  { id: "agent-tools", label: "Agent tools", permissions: null },
  { id: "members", label: "Members", permissions: ["members:manage"] },
];

const DENSITIES: Readonly<Record<GridDensity, string>> = { compact: "Compact", default: "Default", comfortable: "Comfortable" };
const THEMES: Readonly<Record<ThemeMode, string>> = { light: "Light", dark: "Dark" };

const NO_PROPOSALS: ProposalsResponse = { proposals: [], more: false };

const stopped = (title: string): Message => ({ state: "stopped", title });

export function App() {
  const [theme, setTheme] = usePreference<ThemeMode>("theme");
  const [density, setDensity] = usePreference<GridDensity>("density");
  const [active, setActive] = useState<WorkspaceId>("today");
  const [data, setData] = useState<DashboardData | null>(null);
  const [mcpTools, setMcpTools] = useState<readonly McpToolDto[]>([]);
  const [proposals, setProposals] = useState(NO_PROPOSALS);
  const [busy, setBusy] = useState(false);
  /** Changes on every click in the menu, so choosing a page again leaves an open form. */
  const [visit, setVisit] = useState(0);
  const [link, setLink] = useState(() => readLink(window.location.hash));
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [scope, setScopeState] = useState<Scope | undefined>(undefined);
  const [accessDenied, setAccessDenied] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const latestLoad = useRef(0);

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
    setAccessDenied(false);
    setLoadFailed(false);
    setScope(next);
    setScopeState(next);
  }, []);

  const signOutLocally = useCallback(() => {
    setMe(null);
    setMessage(null);
    chooseScope(undefined);
  }, [chooseScope]);

  /** Resolves to false when the page does not show fresh data afterwards. */
  const loadAll = useCallback(async (): Promise<boolean> => {
    latestLoad.current += 1;
    const load = latestLoad.current;
    setLoadFailed(false);
    try {
      const [dash, mcp, proposed] = await Promise.all([fetchDashboard(), fetchMcpTools(), fetchProposals()]);
      if (load !== latestLoad.current) {
        return false;
      }
      setData(withDefaults(dash));
      setMcpTools(mcp.tools);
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
  const visible = (workspace: WorkspaceDefinition) => workspace.permissions === null || workspace.permissions.some(can);
  const scopeIndex =
    me === null || scope === undefined
      ? -1
      : me.memberships.findIndex((m) => m.tenantId === scope.tenantId && m.companyId === scope.companyId);

  const openPage = (id: WorkspaceId) => {
    setActive(id);
    setVisit((count) => count + 1);
    setMessage(null);
    void refreshProposals();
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
    return <main className="oz-auth">Loading…</main>;
  }
  if (me === null) {
    return <Login onSignedIn={() => void loadSession()} />;
  }

  const Screen = activeWorkspace.Screen;
  const waiting = proposals.proposals.filter((proposal) => proposal.status === "pending").length;
  const waitingCount = `${waiting}${proposals.more && waiting === proposals.proposals.length ? "+" : ""}`;
  const company = `${scope?.tenantId}|${scope?.companyId}`;
  const screenProps = { can, busy, run: (done: string, action: () => Promise<unknown>, posts = false) => void runAction(done, action, posts), onSaved: (done: string, posts = false) => showSaved(done, posts) };

  return (
    <div className="oz-app">
      <nav className="oz-side" aria-label="Main">
        <div className="oz-logo" role="img" aria-label="Ozeno" />
        <div className="oz-menu">
          {WORKSPACES.filter(visible).map((item) => (
            <button key={item.id} type="button" className="oz-nav" aria-current={active === item.id ? "page" : undefined} onClick={() => openPage(item.id)}>
              {item.label}
              {item.id === "approvals" && waiting > 0 && (
                <span className="tabular-nums">
                  {waitingCount}
                  <span className="oz-sr"> waiting</span>
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="oz-side-foot">
          <span className="oz-muted">{me.user.email}</span>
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
          <Button onClick={() => void handleSignOut()}>Sign out</Button>
          <small className="oz-muted">Open source, AGPLv3</small>
        </div>
      </nav>

      <div className="oz-main">
        <header className="oz-topbar">
          <Choice label="Row height" options={DENSITIES} value={density} onChange={setDensity} />
          <Choice label="Theme" options={THEMES} value={theme} onChange={setTheme} />
        </header>
        <main className="oz-content">
          {message !== null && <Notice {...message} onDismiss={() => setMessage(null)} />}
          {data !== null ? (
            <>
              {active === "today" && waiting > 0 && (
                <Notice state="proposed" title={waiting === 1 ? "1 proposal waits for your decision" : `${waitingCount} proposals wait for your decision`} detail="Open Approvals to check what would change." />
              )}
              {active === "today" && data.needsSetup ? (
                <Setup key={company} can={can} onSaved={screenProps.onSaved} />
              ) : (
                Screen !== undefined && <Screen key={`${company}|${visit}`} data={data} {...screenProps} />
              )}
              {active === "approvals" && <Approvals key={company} data={data} list={proposals} onMessage={setMessage} onSaved={showSaved} onStale={refreshProposals} />}
              {active === "agents" && <Agents key={company} onError={showError} onDone={showDone} />}
              {active === "members" && <Members key={company} onError={showError} onDone={showDone} />}
              {active === "agent-tools" && <AgentTools tools={mcpTools} />}
            </>
          ) : scope === undefined ? (
            <Notice state="attention" title="You do not belong to a company yet" detail="Ask an owner to invite you." />
          ) : accessDenied ? (
            <Notice state="attention" title="You cannot see this company's data" detail="Ask an owner of the company to check your role, or choose another company." />
          ) : loadFailed ? (
            <div>
              <Button
                kind="main"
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
