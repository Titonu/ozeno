import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import type { GridDensity, ThemeMode } from "@ozeno/zenui";
import {
  ApiError,
  fetchDashboard,
  fetchMcpTools,
  fetchMe,
  logout,
  setScope,
  withDefaults,
  type DashboardData,
  type MeResponse,
  type McpToolDto,
  type Scope,
} from "./api";
import { ACTION_UNCERTAIN, errorText, UNREACHABLE } from "./errors";
import { usePreference } from "./preferences";
import { Accounting } from "./screens/Accounting";
import { AgentTools } from "./screens/AgentTools";
import { Inventory } from "./screens/Inventory";
import { LinkPage, readLink } from "./screens/LinkPage";
import { Login } from "./screens/Login";
import { Members } from "./screens/Members";
import { Purchasing } from "./screens/Purchasing";
import { Sales } from "./screens/Sales";
import type { ScreenProps } from "./screens/shared";
import { Today } from "./screens/Today";
import { inWords } from "./status";
import { Button } from "./ui/Button";
import { Choice } from "./ui/Choice";
import { Notice } from "./ui/Notice";

type WorkspaceId = "today" | "accounting" | "sales" | "inventory" | "purchasing" | "agent-tools" | "members";

interface WorkspaceDefinition {
  readonly id: WorkspaceId;
  readonly label: string;
  /** The permission needed to see it; null means any signed-in user. */
  readonly permission: string | null;
  /** The screen, when it needs only the company's data. */
  readonly Screen?: ComponentType<ScreenProps>;
}

/** The menu, in order. */
const WORKSPACES: readonly WorkspaceDefinition[] = [
  { id: "today", label: "Today", permission: null, Screen: Today },
  { id: "accounting", label: "Accounting", permission: "accounting:read", Screen: Accounting },
  { id: "sales", label: "Sales", permission: "crm:read", Screen: Sales },
  { id: "inventory", label: "Inventory", permission: "inventory:read", Screen: Inventory },
  { id: "purchasing", label: "Purchasing", permission: "purchase:read", Screen: Purchasing },
  { id: "agent-tools", label: "Agent tools", permission: null },
  { id: "members", label: "Members", permission: "members:manage" },
];

const DENSITIES: Readonly<Record<GridDensity, string>> = { compact: "Compact", default: "Default", comfortable: "Comfortable" };
const THEMES: Readonly<Record<ThemeMode, string>> = { light: "Light", dark: "Dark" };

interface Message {
  readonly state?: "posted" | "stopped";
  readonly title: string;
  readonly detail?: string;
}

const stopped = (title: string): Message => ({ state: "stopped", title });

export function App() {
  const [theme, setTheme] = usePreference<ThemeMode>("theme");
  const [density, setDensity] = usePreference<GridDensity>("density");
  const [active, setActive] = useState<WorkspaceId>("today");
  const [data, setData] = useState<DashboardData | null>(null);
  const [mcpTools, setMcpTools] = useState<readonly McpToolDto[]>([]);
  const [busy, setBusy] = useState(false);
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
      const [dash, mcp] = await Promise.all([fetchDashboard(), fetchMcpTools()]);
      if (load !== latestLoad.current) {
        return false;
      }
      setData(withDefaults(dash));
      setMcpTools(mcp.tools);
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

  const runAction = async (done: string, action: () => Promise<unknown>, posts: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      const fresh = await loadAll();
      setMessage({
        title: done,
        ...(posts ? { state: "posted" } : {}),
        ...(fresh ? {} : { detail: "This page could not be refreshed, so it may show old figures. Reload it before you do anything else." }),
      });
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
  const visible = (workspace: WorkspaceDefinition) => workspace.permission === null || can(workspace.permission);
  const scopeIndex =
    me === null || scope === undefined
      ? -1
      : me.memberships.findIndex((m) => m.tenantId === scope.tenantId && m.companyId === scope.companyId);

  const openPage = (id: WorkspaceId) => {
    setActive(id);
    setMessage(null);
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
  const screenProps = { can, busy, run: (done: string, action: () => Promise<unknown>, posts = false) => void runAction(done, action, posts) };

  return (
    <div className="oz-app">
      <nav className="oz-side" aria-label="Main">
        <div className="oz-logo" role="img" aria-label="Ozeno" />
        <div className="oz-menu">
          {WORKSPACES.filter(visible).map((item) => (
            <button key={item.id} type="button" className="oz-nav" aria-current={active === item.id ? "page" : undefined} onClick={() => openPage(item.id)}>
              {item.label}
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
              {Screen !== undefined && <Screen data={data} {...screenProps} />}
              {active === "members" && <Members key={`${scope?.tenantId}|${scope?.companyId}`} onError={showError} onDone={showDone} />}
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
