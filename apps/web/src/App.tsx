import { useCallback, useEffect, useState } from "react";
import {
  formatBps,
  formatMinorUnits,
  getEpistemicTokenSpec,
  type GridDensity,
  type ThemeMode,
} from "@ozeno/zenui";
import {
  advanceOpportunity,
  ApiError,
  billPo,
  convertSalesOrderToInvoice,
  fetchDashboard,
  fetchMcpTools,
  fetchMe,
  logout,
  receivePoLine,
  setScope,
  withDefaults,
  type DashboardData,
  type MeResponse,
  type McpToolDto,
  type Scope,
} from "./api";
import { Login } from "./Login";
import { Members } from "./Members";
import { LinkPage, readLink } from "./LinkPage";

type WorkspaceId =
  | "overview"
  | "accounting"
  | "crm"
  | "inventory"
  | "purchase"
  | "mcp"
  | "members";

interface WorkspaceDefinition {
  readonly id: WorkspaceId;
  readonly label: string;
  readonly iconFile: string;
  readonly section: "core" | "platform";
}

/* Declarative workspace registry — ready for schema-driven AutoRenderer & Ozeno Studio */
const WORKSPACE_REGISTRY: readonly WorkspaceDefinition[] = [
  { id: "overview", label: "Home", iconFile: "ozeno-agents.svg", section: "core" },
  { id: "accounting", label: "Accounting", iconFile: "ozeno-accounting.svg", section: "core" },
  { id: "crm", label: "CRM & Sales", iconFile: "ozeno-crm-sales.svg", section: "core" },
  { id: "inventory", label: "Inventory", iconFile: "ozeno-inventory.svg", section: "core" },
  { id: "purchase", label: "Purchase (3-Way)", iconFile: "ozeno-purchase.svg", section: "core" },
  { id: "mcp", label: "MCP Tools", iconFile: "ozeno-studio.svg", section: "platform" },
  { id: "members", label: "Members", iconFile: "ozeno-studio.svg", section: "platform" },
];

/** The permission a workspace needs to be shown; null means any signed-in user. */
const WORKSPACE_PERMISSION: Readonly<Record<WorkspaceId, string | null>> = {
  overview: null,
  accounting: "accounting:read",
  crm: "crm:read",
  inventory: "inventory:read",
  purchase: "purchase:read",
  mcp: null,
  members: "members:manage",
};

const DECIMAL_QTY_REGEX = /^\d+(?:\.\d{1,6})?$/;

function parseQtyToMicros(qty: string): bigint {
  if (!DECIMAL_QTY_REGEX.test(qty)) {
    throw new Error(`Invalid quantity string: "${qty}"`);
  }
  const dotIdx = qty.indexOf(".");
  if (dotIdx === -1) {
    return BigInt(qty) * 1_000_000n;
  }
  const whole = qty.slice(0, dotIdx);
  const frac = qty.slice(dotIdx + 1).padEnd(6, "0");
  return BigInt(whole) * 1_000_000n + BigInt(frac);
}

function formatMicrosToQty(micros: bigint): string {
  if (micros <= 0n) {
    return "0";
  }
  const whole = micros / 1_000_000n;
  let frac = (micros % 1_000_000n).toString().padStart(6, "0");
  while (frac.endsWith("0")) {
    frac = frac.slice(0, -1);
  }
  return frac.length === 0 ? whole.toString() : `${whole.toString()}.${frac}`;
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>("dark");
  const [density, setDensity] = useState<GridDensity>("default");
  const [active, setActive] = useState<WorkspaceId>("overview");
  const [data, setData] = useState<DashboardData | null>(null);
  const [mcpTools, setMcpTools] = useState<readonly McpToolDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState(() => readLink(window.location.hash));
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [scope, setScopeState] = useState<Scope | undefined>(undefined);
  const [accessDenied, setAccessDenied] = useState(false);
  const [toast, setToast] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  useEffect(() => {
    const onHashChange = () => setLink(readLink(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const chooseScope = useCallback((next: Scope | undefined) => {
    setScope(next);
    setScopeState(next);
  }, []);

  const signOutLocally = useCallback(() => {
    setMe(null);
    setData(null);
    setToast(null);
    chooseScope(undefined);
  }, [chooseScope]);

  const loadAll = useCallback(async () => {
    try {
      const [dash, mcp] = await Promise.all([fetchDashboard(), fetchMcpTools()]);
      setData(withDefaults(dash));
      setMcpTools(mcp.tools);
      setAccessDenied(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        signOutLocally();
        return;
      }
      if (err instanceof ApiError && err.status === 403) {
        setAccessDenied(true);
        return;
      }
      setToast({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to connect to Ozeno API server",
      });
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
        setToast({ kind: "error", text: err instanceof Error ? err.message : "Failed to connect to Ozeno API server" });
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

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    setToast(null);
    try {
      await fn();
      await loadAll();
      setToast({ kind: "success", text: label });
    } catch (err) {
      setToast({
        kind: "error",
        text: err instanceof Error ? err.message : "Action failed",
      });
    } finally {
      setBusy(false);
    }
  };

  // Stable identities: Members reloads whenever these change.
  const showError = useCallback((text: string) => setToast({ kind: "error", text }), []);
  const showSuccess = useCallback((text: string) => setToast({ kind: "success", text }), []);

  const activeWorkspace = WORKSPACE_REGISTRY.find((w) => w.id === active)!;
  const currentMembership = me?.memberships.find(
    (m) => scope !== undefined && m.tenantId === scope.tenantId && m.companyId === scope.companyId,
  );
  const can = (permission: string) => currentMembership?.permissions.includes(permission) ?? false;
  const visible = (workspace: WorkspaceDefinition) => {
    const required = WORKSPACE_PERMISSION[workspace.id];
    return required === null || can(required);
  };
  const scopeIndex =
    me === null || scope === undefined
      ? -1
      : me.memberships.findIndex((m) => m.tenantId === scope.tenantId && m.companyId === scope.companyId);

  const handleSignOut = async () => {
    await logout().catch(() => undefined);
    signOutLocally();
  };

  useEffect(() => {
    if (me !== null && !visible(activeWorkspace)) {
      setActive("overview");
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
      <div className="oz-shell">
        <main className="oz-main">
          <div className="oz-card">Loading…</div>
        </main>
      </div>
    );
  }
  if (me === null) {
    return <Login onSignedIn={() => void loadSession()} />;
  }
  const truthSpec = getEpistemicTokenSpec("ozeno_jade");
  const agentSpec = getEpistemicTokenSpec("zenith_indigo");

  const accountNameById = new Map(
    (data?.accounts ?? []).map((a) => [a.id, `${a.code} · ${a.name}`]),
  );
  const stockInterimNet =
    data?.trialBalance.accounts.find((a) => a.accountId === "2150-stock-interim")
      ?.netDebitMinusCredit ?? "0";

  return (
    <div className="oz-shell">
      {/* Persistent Navigation Sidebar */}
      <aside className="oz-sidebar">
        <div className="oz-brand">
          <img
            src={`/brand/logo/ozeno-lockup-transparent-${theme === "dark" ? "light" : "dark"}-text.svg`}
            alt="Ozeno"
          />
        </div>

        <div>
          <div className="oz-nav-section-label">P1 Zero-State Wedge</div>
          <nav className="oz-nav-list">
            {WORKSPACE_REGISTRY.filter((w) => w.section === "core" && visible(w)).map((item) => (
              <button
                key={item.id}
                type="button"
                className="oz-nav-item"
                data-active={active === item.id}
                onClick={() => setActive(item.id)}
              >
                <img
                  className="oz-nav-icon"
                  src={`/brand/app-icons/${theme}/${item.iconFile}`}
                  alt=""
                />
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div>
          <div className="oz-nav-section-label">Kernel &amp; AI Surface</div>
          <nav className="oz-nav-list">
            {WORKSPACE_REGISTRY.filter((w) => w.section === "platform" && visible(w)).map((item) => (
              <button
                key={item.id}
                type="button"
                className="oz-nav-item"
                data-active={active === item.id}
                onClick={() => setActive(item.id)}
              >
                <img
                  className="oz-nav-icon"
                  src={`/brand/app-icons/${theme}/${item.iconFile}`}
                  alt=""
                />
                <span>{item.label}</span>
                {item.id === "mcp" && <span className="oz-pill">{mcpTools.length}</span>}
              </button>
            ))}
          </nav>
        </div>

        <div className="oz-sidebar-footer">
          <div>Signed in as {me.user.email}</div>
          <select
            aria-label="Company"
            className="oz-scope-val"
            value={String(scopeIndex)}
            onChange={(e) => {
              const next = me.memberships[Number(e.target.value)];
              chooseScope(next === undefined ? undefined : { tenantId: next.tenantId, companyId: next.companyId });
            }}
          >
            {me.memberships.map((m, index) => (
              <option key={`${m.tenantId}|${m.companyId}`} value={String(index)}>
                {m.companyName} · {m.role}
              </option>
            ))}
          </select>
          <button type="button" className="oz-btn" onClick={() => void handleSignOut()}>
            Sign out
          </button>
          <div>Open Core · AGPLv3 + MIT ZenUI</div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="oz-main">
        <header className="oz-topbar">
          <div className="oz-topbar-left">
            <h1 className="oz-topbar-title">{activeWorkspace.label}</h1>
            {/* Only for roles that received the data: withDefaults would otherwise claim "balanced". */}
            {data && can("accounting:read") && (
              <>
                <span
                  className={`oz-pill ${
                    data.trialBalance.isBalanced ? "oz-pill-truth" : "oz-pill-danger"
                  }`}
                >
                  <span className="oz-dot" />
                  {data.trialBalance.isBalanced ? "Ledger Balanced" : "Unbalanced"}
                </span>
                <span
                  className={`oz-pill ${
                    data.auditChainValid ? "oz-pill-truth" : "oz-pill-danger"
                  }`}
                >
                  <span className="oz-dot" />
                  {data.auditChainValid ? "Audit Chain Valid" : "Audit Broken"}
                </span>
              </>
            )}
          </div>

          <div className="oz-topbar-right">
            <div className="oz-segmented" role="group" aria-label="Grid density">
              {(["compact", "default", "comfortable"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className="oz-seg-btn"
                  data-active={density === d}
                  onClick={() => setDensity(d)}
                >
                  {d === "compact" ? "32px" : d === "default" ? "40px" : "48px"}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="oz-btn"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? "Light Mode" : "Dark Mode"}
            </button>
          </div>
        </header>

        <main className="oz-content">
          {toast && (
            <div
              className={`oz-toast ${
                toast.kind === "success" ? "oz-toast-success" : "oz-toast-error"
              }`}
            >
              <span>{toast.text}</span>
              <button type="button" className="oz-btn" onClick={() => setToast(null)}>
                Dismiss
              </button>
            </div>
          )}

          {!data && accessDenied ? (
            <div className="oz-card">
              <div className="oz-card-title">This company has no Ozeno workspace yet.</div>
              <div className="oz-kpi-label">
                Load the demo data with: <code>pnpm --filter @ozeno/server run seed</code>
              </div>
            </div>
          ) : !data ? (
            <div className="oz-card">
              <div className="oz-card-title">Connecting to @ozeno/server (localhost:4000)...</div>
              <div className="oz-kpi-label">
                Start the API server with: <code>pnpm --filter @ozeno/server run dev</code>
              </div>
            </div>
          ) : (
            <>
              {/* OVERVIEW & AI PROPOSALS */}
              {active === "overview" && (
                <>
                  <div className="oz-kpi-grid">
                    {can("accounting:read") && (
                    <div className="oz-card">
                      <span className="oz-kpi-label">Trial Balance Debits = Credits</span>
                      <span className="oz-kpi-value tabular-nums">
                        {formatMinorUnits(data.trialBalance.totalDebits, data.currency, data.scale)}
                      </span>
                      <span className="oz-pill oz-pill-truth">
                        <span className="oz-dot" />
                        {truthSpec.label}
                      </span>
                    </div>
                    )}

                    {can("crm:read") && (
                    <div className="oz-card">
                      <span className="oz-kpi-label">Weighted Sales Pipeline</span>
                      <span className="oz-kpi-value tabular-nums">
                        {data.weightedPipeline
                          ? formatMinorUnits(
                              data.weightedPipeline.totalWeighted.minorUnits,
                              data.currency,
                              data.scale,
                            )
                          : "$0.00"}
                      </span>
                      <span className="oz-kpi-label">
                        {data.weightedPipeline?.openCount ?? 0} open deal(s)
                      </span>
                    </div>
                    )}

                    {can("accounting:read") && (
                    <div className="oz-card">
                      <span className="oz-kpi-label">Stock Interim (GR/IR Clearing)</span>
                      <span className="oz-kpi-value tabular-nums">
                        {formatMinorUnits(stockInterimNet, data.currency, data.scale)}
                      </span>
                      <span className="oz-kpi-label">
                        {stockInterimNet === "0" ? "Fully cleared" : "Awaiting 3-way matched bill"}
                      </span>
                    </div>
                    )}
                  </div>

                  {!can("accounting:read") && !can("crm:read") && (
                    <div className="oz-card">Open a workspace from the menu to get started.</div>
                  )}

                  {can("accounting:read") && (
                  <div className="oz-card">
                    <h2 className="oz-card-title">Tamper-Evident SHA-256 Audit Chain</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>Seq</th>
                            <th>Entity</th>
                            <th>Record</th>
                            <th>Action</th>
                            <th>Actor</th>
                            <th>Hash</th>
                          </tr>
                        </thead>
                        <tbody>
                          {[...data.auditChain].reverse().map((ev) => (
                            <tr key={ev.seq}>
                              <td className="tabular-nums">{ev.seq}</td>
                              <td>{ev.entity}</td>
                              <td className="tabular-nums">{ev.recordId}</td>
                              <td>{ev.action}</td>
                              <td>{ev.actorId}</td>
                              <td className="tabular-nums">{ev.hash.slice(0, 22)}...</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                  )}
                </>
              )}

              {/* ACCOUNTING */}
              {active === "accounting" && (
                <>
                  <div className="oz-card">
                    <div className="oz-card-header">
                      <h2 className="oz-card-title">Live Trial Balance ({data.currency})</h2>
                      <span className="oz-pill oz-pill-truth">
                        <span className="oz-dot" />
                        Debits{" "}
                        {formatMinorUnits(data.trialBalance.totalDebits, data.currency, data.scale)} =
                        Credits{" "}
                        {formatMinorUnits(data.trialBalance.totalCredits, data.currency, data.scale)}
                      </span>
                    </div>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>Account</th>
                            <th className="oz-num">Debit</th>
                            <th className="oz-num">Credit</th>
                            <th className="oz-num">Net (Dr − Cr)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.trialBalance.accounts.map((row) => (
                            <tr key={row.accountId}>
                              <td>{accountNameById.get(row.accountId) ?? row.accountId}</td>
                              <td className="oz-num tabular-nums">
                                {formatMinorUnits(row.debitTotal, data.currency, data.scale)}
                              </td>
                              <td className="oz-num tabular-nums">
                                {formatMinorUnits(row.creditTotal, data.currency, data.scale)}
                              </td>
                              <td className="oz-num tabular-nums">
                                {formatMinorUnits(row.netDebitMinusCredit, data.currency, data.scale)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="oz-card">
                    <h2 className="oz-card-title">Invoices &amp; Vendor Bills</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>No.</th>
                            <th>Direction</th>
                            <th>Party</th>
                            <th>Issue Date</th>
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.invoices.map((inv) => (
                            <tr key={inv.id}>
                              <td className="tabular-nums">{inv.number ?? "draft"}</td>
                              <td>{inv.direction}</td>
                              <td className="tabular-nums">{inv.partyId}</td>
                              <td className="tabular-nums">{inv.issueDate}</td>
                              <td>
                                <span className="oz-pill oz-pill-truth">{inv.status}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}

              {/* CRM & SALES */}
              {active === "crm" && (
                <>
                  <div className="oz-card">
                    <h2 className="oz-card-title">Dynamic Sales Pipeline</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>Opportunity</th>
                            <th>Party</th>
                            <th>Stage</th>
                            <th className="oz-num">Expected</th>
                            <th className="oz-num">Prob.</th>
                            <th>Source</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.opportunities.map((opp) => (
                            <tr key={opp.id}>
                              <td>{opp.title}</td>
                              <td className="tabular-nums">{opp.partyId}</td>
                              <td>
                                <span className="oz-pill">{opp.stageId}</span>
                              </td>
                              <td className="oz-num tabular-nums">
                                {formatMinorUnits(
                                  opp.expectedRevenue.minorUnits,
                                  opp.expectedRevenue.currency,
                                  opp.expectedRevenue.scale,
                                )}
                              </td>
                              <td className="oz-num tabular-nums">
                                {formatBps(opp.probabilityBps)}
                              </td>
                              <td>{opp.probabilitySource}</td>
                              <td>
                                {opp.stageId !== "won" && can("crm:write") && (
                                  <button
                                    type="button"
                                    className="oz-btn oz-btn-agent"
                                    disabled={busy}
                                    onClick={() =>
                                      void runAction(
                                        `Advanced ${opp.id} → ${
                                          opp.stageId === "proposal" ? "negotiation" : "won"
                                        } (emitted StageTransitionEvent).`,
                                        () =>
                                          advanceOpportunity(
                                            opp.id,
                                            opp.stageId === "proposal" ? "negotiation" : "won",
                                          ),
                                      )
                                    }
                                  >
                                    {opp.stageId === "proposal"
                                      ? "Move → Negotiation (AI 80%)"
                                      : "Mark Won"}
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="oz-card">
                    <h2 className="oz-card-title">Sales Orders → Zero-Drift Invoice Bridge</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>Order ID</th>
                            <th>Party</th>
                            <th>Order Date</th>
                            <th>Status</th>
                            <th>Invoice</th>
                            <th>Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.salesOrders.map((so) => (
                            <tr key={so.id}>
                              <td className="tabular-nums">{so.id}</td>
                              <td className="tabular-nums">{so.partyId}</td>
                              <td className="tabular-nums">{so.orderDate}</td>
                              <td>
                                <span
                                  className={`oz-pill ${
                                    so.status === "invoiced" ? "oz-pill-truth" : ""
                                  }`}
                                >
                                  {so.status}
                                </span>
                              </td>
                              <td className="tabular-nums">{so.invoiceId ?? "—"}</td>
                              <td>
                                {so.status === "confirmed" && can("crm:invoice") && (
                                  <button
                                    type="button"
                                    className="oz-btn oz-btn-truth"
                                    disabled={busy}
                                    onClick={() =>
                                      void runAction(
                                        `Converted ${so.id} into posted GL invoice.`,
                                        () =>
                                          convertSalesOrderToInvoice(so.id),
                                      )
                                    }
                                  >
                                    Convert &amp; Post Invoice
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}

              {/* INVENTORY */}
              {active === "inventory" && (
                <>
                  <div className="oz-card">
                    <h2 className="oz-card-title">Warehouse Availability (Active Internal Locations)</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>SKU</th>
                            <th>Product</th>
                            <th>Location</th>
                            <th>Costing</th>
                            <th className="oz-num">On Hand</th>
                            <th className="oz-num">Reserved</th>
                            <th className="oz-num">Available</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.inventoryAvailability.map((row) => (
                            <tr key={`${row.productId}-${row.locationId}`}>
                              <td className="tabular-nums">{row.sku}</td>
                              <td>{row.name}</td>
                              <td>{row.locationCode}</td>
                              <td>{row.costingMethod.toUpperCase()}</td>
                              <td className="oz-num tabular-nums">{row.onHand}</td>
                              <td className="oz-num tabular-nums">{row.reserved}</td>
                              <td className="oz-num tabular-nums">{row.available}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {can("accounting:read") && (
                  <div className="oz-card">
                    <h2 className="oz-card-title">FIFO Perpetual Valuation Layers</h2>
                    <div className="oz-table-wrap">
                      <table className="oz-table">
                        <thead>
                          <tr>
                            <th>Layer ID</th>
                            <th>Product</th>
                            <th>Received</th>
                            <th className="oz-num">Remaining Qty</th>
                            <th className="oz-num">Unit Cost</th>
                            <th className="oz-num">Remaining Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(data.inventory.valuationLayers ?? []).map((layer) => (
                            <tr key={layer.id}>
                              <td className="tabular-nums">{layer.id}</td>
                              <td className="tabular-nums">{layer.productId}</td>
                              <td className="tabular-nums">{layer.receivedDate}</td>
                              <td className="oz-num tabular-nums">{layer.remainingQty}</td>
                              <td className="oz-num tabular-nums">
                                {formatMinorUnits(
                                  layer.unitCost.minorUnits,
                                  layer.unitCost.currency,
                                  layer.unitCost.scale,
                                )}
                              </td>
                              <td className="oz-num tabular-nums">
                                {layer.remainingValue
                                  ? formatMinorUnits(
                                      layer.remainingValue.minorUnits,
                                      layer.remainingValue.currency,
                                      layer.remainingValue.scale,
                                    )
                                  : "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                  )}
                </>
              )}

              {/* PURCHASE & 3-WAY MATCH */}
              {active === "purchase" && (
                <div className="oz-card">
                  <div className="oz-card-header">
                    <h2 className="oz-card-title">
                      Purchase Orders — 3-Way Match (PO ↔ Receipt ↔ Vendor Bill)
                    </h2>
                    <span className="oz-pill oz-pill-truth">
                      Stock Interim:{" "}
                      {formatMinorUnits(stockInterimNet, data.currency, data.scale)}
                    </span>
                  </div>
                  <div className="oz-table-wrap">
                    <table className="oz-table">
                      <thead>
                        <tr>
                          <th>PO ID</th>
                          <th>Vendor</th>
                          <th>Line</th>
                          <th>Status</th>
                          <th className="oz-num">Ordered</th>
                          <th className="oz-num">Received</th>
                          <th className="oz-num">Billed</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.purchaseOrders.flatMap((po) =>
                          po.lines.map((line) => {
                            const remainingToReceiveMicros =
                              parseQtyToMicros(line.orderedQty) -
                              parseQtyToMicros(line.receivedQty);
                            const remainingToBillMicros =
                              parseQtyToMicros(line.receivedQty) -
                              parseQtyToMicros(line.billedQty);
                            const remainingToReceive = formatMicrosToQty(
                              remainingToReceiveMicros,
                            );
                            const remainingToBill = formatMicrosToQty(
                              remainingToBillMicros,
                            );
                            const unitPriceMinor = line.unitPrice?.minorUnits;
                            const overpricedMinor = (
                              BigInt(unitPriceMinor ?? "0") * 2n +
                              100n
                            ).toString();
                            const canReceive =
                              (po.status === "confirmed" ||
                                po.status === "partially_received") &&
                              remainingToReceiveMicros > 0n;
                            const canBill =
                              (po.status === "partially_received" ||
                                po.status === "received") &&
                              remainingToBillMicros > 0n;
                            return (
                              <tr key={`${po.id}-${line.lineId}`}>
                                <td className="tabular-nums">{po.id}</td>
                                <td className="tabular-nums">{po.vendorPartyId}</td>
                                <td className="tabular-nums">{line.lineId}</td>
                                <td>
                                  <span
                                    className={`oz-pill ${
                                      po.status === "billed"
                                        ? "oz-pill-truth"
                                        : po.status === "received"
                                          ? "oz-pill-warn"
                                          : ""
                                    }`}
                                  >
                                    {po.status}
                                  </span>
                                </td>
                                <td className="oz-num tabular-nums">{line.orderedQty}</td>
                                <td className="oz-num tabular-nums">{line.receivedQty}</td>
                                <td className="oz-num tabular-nums">{line.billedQty}</td>
                                <td>
                                  <div className="oz-actions">
                                    {canReceive && can("purchase:receive") && (
                                      <button
                                        type="button"
                                        className="oz-btn oz-btn-truth"
                                        disabled={busy}
                                        onClick={() =>
                                          void runAction(
                                            `Received ${remainingToReceive} units on ${po.id} (${line.lineId}) into WH-JKT FIFO ledger.`,
                                            () =>
                                              receivePoLine(
                                                po.id,
                                                line.lineId,
                                                remainingToReceive,
                                              ),
                                          )
                                        }
                                      >
                                        Receive Goods ({remainingToReceive})
                                      </button>
                                    )}
                                    {canBill && unitPriceMinor !== undefined && can("purchase:write") && can("accounting:write") && (
                                      <>
                                        <button
                                          type="button"
                                          className="oz-btn oz-btn-danger"
                                          disabled={busy}
                                          onClick={() =>
                                            void runAction(
                                              "Blocked overpriced bill",
                                              () =>
                                                billPo(
                                                  po.id,
                                                  line.lineId,
                                                  remainingToBill,
                                                  overpricedMinor,
                                                ),
                                            )
                                          }
                                        >
                                          Test Overpriced Bill (422)
                                        </button>
                                        <button
                                          type="button"
                                          className="oz-btn oz-btn-truth"
                                          disabled={busy}
                                          onClick={() =>
                                            void runAction(
                                              `3-Way Matched bill posted for ${po.id} (${line.lineId}) — Stock Interim cleared to $0.00!`,
                                              () =>
                                                billPo(
                                                  po.id,
                                                  line.lineId,
                                                  remainingToBill,
                                                  unitPriceMinor,
                                                ),
                                            )
                                          }
                                        >
                                          Match &amp; Post Bill
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          }),
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {active === "members" && (
                <Members
                  key={`${scope?.tenantId}|${scope?.companyId}`}
                  onError={showError}
                  onDone={showSuccess}
                />
              )}

              {/* MCP TOOLS INSPECTOR */}
              {active === "mcp" && (
                <div className="oz-card">
                  <div className="oz-card-header">
                    <h2 className="oz-card-title">
                      Compiled Scoped MCP Tools ({mcpTools.length})
                    </h2>
                    <span className="oz-pill oz-pill-agent">
                      BYOK · Zero Model Lock-In
                    </span>
                  </div>
                  <div className="oz-table-wrap">
                    <table className="oz-table">
                      <thead>
                        <tr>
                          <th>Tool Name</th>
                          <th>Zenblock Resource</th>
                          <th>Required Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {mcpTools.map((tool) => (
                          <tr key={tool.name}>
                            <td className="tabular-nums">{tool.name}</td>
                            <td>{tool.resource}</td>
                            <td>
                              <span className="oz-pill">{tool.requiredAction}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
