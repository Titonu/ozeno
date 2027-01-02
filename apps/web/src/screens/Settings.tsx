import { useState } from "react";
import type { Loaded } from "../loading";
import { useLoaded } from "../useLoading";
import { formatBps } from "@ozeno/zenui";
import { fetchPurchasingLimits, fetchSecurityEvents, newId, runAction, savePurchasingLimits, type AccountDto, type FiscalPeriodDto, type PurchasingLimitsDto, type WorkspaceDto } from "../api";
import { dayAfter, periodName } from "../dates";
import { errorText, UNREACHABLE } from "../errors";
import { bpsToPercent, percentToBps } from "../percent";
import { inWords } from "../status";
import { Button } from "../ui/Button";
import { Facts } from "../ui/Facts";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { Notice } from "../ui/Notice";
import { SecurityEvents } from "./SecurityEvents";
import { DefaultAccountsForm, OpeningInvoiceForm, OpeningStockForm } from "./OpeningForms";
import { ActiveField, activeWord, changedFields, type MovedProps, type ScreenProps } from "./shared";

type Page =
  | { readonly kind: "account"; readonly account: AccountDto | null }
  | { readonly kind: "open-year"; readonly startDate: string }
  | { readonly kind: "close"; readonly period: FiscalPeriodDto }
  | { readonly kind: "limits"; readonly limits: PurchasingLimitsDto }
  | { readonly kind: "default-accounts" | "opening-invoice" | "opening-stock" };

const ACCOUNT_TYPES = ["asset", "liability", "equity", "revenue", "expense"] as const;

/** Accounts and periods, and for the owner the limits supplier bills are checked against and the security events. */
export function Settings({ workspace, version, can, onSaved }: MovedProps) {
  const [page, setPage] = useState<Page | null>(null);
  const close = () => setPage(null);
  /** A list that is too long is absent, and only the sections that need it say so. */
  const tooManyAccounts = workspace.tooLong.includes("accounts");
  const tooManyPeriods = workspace.tooLong.includes("fiscalPeriods");
  const data = { ...workspace, accounts: workspace.accounts ?? [], fiscalPeriods: workspace.fiscalPeriods ?? [] };

  // Sign-ins are worth a look before setup too.
  const events = can("members:manage") && <SecurityEvents read={fetchSecurityEvents} version={version} />;
  if (workspace.needsSetup) {
    return (
      <>
        <h1 className="oz-title">Settings</h1>
        <Notice state="attention" title="This company is not set up yet" detail={can("company:configure") ? "Open Today to set it up." : "Its owner has to finish setup first."} />
        {events}
      </>
    );
  }
  switch (page?.kind) {
    case "account":
      return <AccountForm account={page.account} data={data} onSaved={onSaved} onClose={close} />;
    case "open-year":
      return (
        <FormPage
          title="Open the next year"
          intro={`This opens 12 monthly periods, from ${page.startDate}.`}
          action="Open 12 periods"
          save={() => runAction("accounting.period.open_year", { startDate: page.startDate })}
          onSaved={() => onSaved("12 periods opened")}
          onClose={close}
        >
          {() => null}
        </FormPage>
      );
    case "close": {
      const name = periodName(page.period);
      return (
        <FormPage
          title={`Close ${name}?`}
          intro="Nothing can be posted in a closed period, and it can never be opened again."
          action={`Close ${name}`}
          danger
          save={() => runAction("accounting.period.close", { periodId: page.period.id })}
          onSaved={() => onSaved(`${name} closed`)}
          onClose={close}
        >
          {() => null}
        </FormPage>
      );
    }
    case "limits":
      return <LimitsForm limits={page.limits} onSaved={onSaved} onClose={close} />;
    case "default-accounts":
      return <DefaultAccountsForm data={data} onSaved={onSaved} onClose={close} />;
    case "opening-invoice":
      return <OpeningInvoiceForm data={data} onSaved={onSaved} onClose={close} />;
    case "opening-stock":
      return <OpeningStockForm data={data} onSaved={onSaved} onClose={close} />;
  }

  const last = data.fiscalPeriods.at(-1);
  const accountName = (id: string | undefined) => {
    const account = data.accounts.find((candidate) => candidate.id === id);
    return account === undefined ? "Not chosen yet" : `${account.code} ${account.name}`;
  };
  const oldestOpen = data.fiscalPeriods.find((period) => period.status === "open");
  return (
    <>
      <h1 className="oz-title">Settings</h1>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Accounts</h2>
          {can("accounting:write") && (
            <Button onClick={() => setPage({ kind: "account", account: null })}>
              New account
            </Button>
          )}
        </div>
        {tooManyAccounts ? (
          <p className="oz-muted">There are more than 2,000 accounts, so they cannot be listed here.</p>
        ) : (
          <LedgerTable
            label="Accounts"
            rows={data.accounts}
            rowKey={(account) => account.id}
            empty="No accounts yet."
            columns={[
              { head: "Code", cell: (account) => account.code },
              { head: "Name", cell: (account) => account.name },
              { head: "Type", cell: (account) => inWords(account.type) },
              { head: "Bank or cash", cell: (account) => (account.isCash ? "Yes" : "") },
              { head: "Status", cell: (account) => activeWord(account.isActive) },
              {
                head: "Action",
                cell: (account) =>
                  can("accounting:write") && (
                    <Button kind="link" aria-label={`Edit ${account.code} ${account.name}`} onClick={() => setPage({ kind: "account", account })}>
                      Edit
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </section>
      {data.settingAccounts !== undefined && (
        <section>
          <div className="oz-section-head">
            <h2 className="oz-section">Default accounts</h2>
            {can("accounting:write") && !tooManyAccounts && <Button onClick={() => setPage({ kind: "default-accounts" })}>Change default accounts</Button>}
          </div>
          {tooManyAccounts ? (
            <p className="oz-muted">There are more than 2,000 accounts, so the default accounts cannot be shown or changed here.</p>
          ) : (
            <Facts
              facts={[
                ["Sales", accountName(data.settingAccounts.salesAccountId)],
                ["Opening balance", accountName(data.settingAccounts.openingBalanceAccountId)],
              ]}
            />
          )}
        </section>
      )}
      {can("accounting:write") && (
        <section>
          <h2 className="oz-section">Opening balances</h2>
          <p className="oz-muted">What you had and owed before you started with Ozeno. Bring in bank and other balances as a journal entry, on the Accounting page.</p>
          <div className="oz-actions oz-actions--wrap">
            <Button onClick={() => setPage({ kind: "opening-invoice" })}>Bring in an invoice or bill</Button>
            {can("inventory:write") && <Button onClick={() => setPage({ kind: "opening-stock" })}>Bring in stock</Button>}
          </div>
        </section>
      )}
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Periods</h2>
          {can("accounting:close_period") && last !== undefined && (
            <Button onClick={() => setPage({ kind: "open-year", startDate: dayAfter(last.endDate) })}>
              Open next year
            </Button>
          )}
        </div>
        {tooManyPeriods ? (
          <p className="oz-muted">There are more than 2,000 periods, so they cannot be listed here.</p>
        ) : (
          <LedgerTable
            label="Periods"
            rows={data.fiscalPeriods}
            rowKey={(period) => period.id}
            empty="No periods yet."
            columns={[
              { head: "Period", cell: (period) => periodName(period) },
              { head: "Status", cell: (period) => inWords(period.status) },
              {
                head: "Action",
                // Periods close in order, so only the oldest open one has the button.
                cell: (period) =>
                  period === oldestOpen &&
                  can("accounting:close_period") && (
                    <Button kind="link" stop aria-label={`Close ${periodName(period)}`} onClick={() => setPage({ kind: "close", period })}>
                      Close
                    </Button>
                  ),
              },
            ]}
          />
        )}
      </section>
      {can("company:configure") && <Limits version={version} onChange={(limits) => setPage({ kind: "limits", limits })} />}
      {events}
    </>
  );
}

export function AccountForm({
  account,
  data,
  onSaved,
  onClose,
}: { readonly account: AccountDto | null; readonly data: Pick<WorkspaceDto, "settingAccounts">; readonly onClose: () => void } & Pick<ScreenProps, "onSaved">) {
  const [id] = useState(newId);
  const [code, setCode] = useState(account?.code ?? "");
  const [name, setName] = useState(account?.name ?? "");
  const [type, setType] = useState("");
  const [isActive, setIsActive] = useState(account?.isActive ?? true);
  const [isCash, setIsCash] = useState(account?.isCash ?? false);
  // Receivables, input tax and stock are assets too, but never money in hand.
  const { arAccountId, taxReceivableAccountId, inventoryAssetAccountId } = data.settingAccounts ?? {};
  const mayHoldCash = (account?.type ?? type) === "asset" && (account === null || ![arAccountId, taxReceivableAccountId, inventoryAssetAccountId].includes(account.id));

  const save = async () => {
    if (account === null) {
      await runAction("accounting.account.create", { id, code, name, type, ...(mayHoldCash && isCash ? { isCash } : {}) });
      return;
    }
    const changes = changedFields({ code: account.code, name: account.name, isActive: account.isActive, isCash: account.isCash }, { code: code.trim(), name: name.trim(), isActive, isCash });
    if (changes !== null) {
      await runAction("accounting.account.update", { accountId: account.id, ...changes });
    }
  };

  return (
    <FormPage
      title={account === null ? "New account" : `Edit ${account.code} ${account.name}`}
      action={account === null ? "Add account" : "Save changes"}
      save={save}
      onSaved={() => onSaved(`${code.trim()} ${name.trim()} ${account === null ? "added" : "saved"}`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <Field label="Code" {...error("code")}>
            {(control) => <input {...control} required autoFocus maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} />}
          </Field>
          <Field label="Name" {...error("name")}>
            {(control) => <input {...control} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          {account === null ? (
            <Field label="Type" help="The type cannot be changed later." {...error("type")}>
              {(control) => (
                <select {...control} required value={type} onChange={(e) => setType(e.target.value)}>
                  <option value="" disabled>
                    Choose a type
                  </option>
                  {ACCOUNT_TYPES.map((value) => (
                    <option key={value} value={value}>
                      {inWords(value)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : (
            <ActiveField help="An inactive account cannot be used on new documents." value={isActive} onChange={setIsActive} {...error("isActive")} />
          )}
          {mayHoldCash && (
            <Field label="Bank or cash" help="Yes if this account holds money. Today adds it to your cash." {...error("isCash")}>
              {(control) => (
                <select {...control} value={String(isCash)} onChange={(e) => setIsCash(e.target.value === "true")}>
                  <option value="false">No</option>
                  <option value="true">Yes</option>
                </select>
              )}
            </Field>
          )}
        </>
      )}
    </FormPage>
  );
}

function Limits({ version, onChange }: { readonly version: number; readonly onChange: (limits: PurchasingLimitsDto) => void }) {
  const loaded = useLoaded(fetchPurchasingLimits, [], version);
  return <LimitsView loaded={loaded.state} onRetry={loaded.reload} onChange={onChange} />;
}

export function LimitsView({ loaded, onRetry, onChange }: { readonly loaded: Loaded<PurchasingLimitsDto>; readonly onRetry: () => void; readonly onChange: (limits: PurchasingLimitsDto) => void }) {
  const limits = loaded.status === "ready" ? loaded.value : null;
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Purchasing limits</h2>
        {limits !== null && (
          <Button onClick={() => onChange(limits)}>
            Change limits
          </Button>
        )}
      </div>
      {loaded.status === "loading" && <p className="oz-muted">Loading…</p>}
      {loaded.status === "failed" && (
        <>
          <Notice state="stopped" title={errorText(loaded.error, UNREACHABLE)} />
          <div className="oz-actions">
            <Button onClick={onRetry}>Try again</Button>
          </div>
        </>
      )}
      {limits !== null && (
        <p>
          A supplier bill may be up to {formatBps(limits.maxPriceVarianceBps)} above or below the ordered price.{" "}
          {limits.allowUnreceivedBilling ? "Goods can be billed before they are received." : "Goods can be billed only after they are received."}
        </p>
      )}
    </section>
  );
}

function LimitsForm({ limits, onSaved, onClose }: { readonly limits: PurchasingLimitsDto; readonly onClose: () => void } & Pick<ScreenProps, "onSaved">) {
  const [percent, setPercent] = useState(bpsToPercent(limits.maxPriceVarianceBps));
  const [unreceived, setUnreceived] = useState(limits.allowUnreceivedBilling);
  const bps = percentToBps(percent);
  return (
    <FormPage
      title="Purchasing limits"
      intro="Every supplier bill is checked against its purchase order with these limits."
      action="Save limits"
      save={() => savePurchasingLimits({ maxPriceVarianceBps: bps ?? 0, allowUnreceivedBilling: unreceived })}
      onSaved={() => onSaved("Purchasing limits saved")}
      onClose={onClose}
    >
      {(error) => (
        <>
          <Field label="Price difference allowed, in percent" help="0 means the price must match exactly." {...error("maxPriceVarianceBps")}>
            {(control) => (
              <input
                {...control}
                required
                inputMode="decimal"
                value={percent}
                // The browser refuses to send the form while this is set, so a typo never becomes a zero.
                ref={(input) => input?.setCustomValidity(bps === null ? "Type a percentage from 0 to 100, with at most 2 decimals" : "")}
                onChange={(e) => setPercent(e.target.value)}
              />
            )}
          </Field>
          <Field label="Goods not received yet" {...error("allowUnreceivedBilling")}>
            {(control) => (
              <select {...control} value={String(unreceived)} onChange={(e) => setUnreceived(e.target.value === "true")}>
                <option value="false">Cannot be billed</option>
                <option value="true">Can be billed</option>
              </select>
            )}
          </Field>
        </>
      )}
    </FormPage>
  );
}
