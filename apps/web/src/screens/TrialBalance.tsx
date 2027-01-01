import { formatAmount } from "@ozeno/zenui";
import type { DashboardData } from "../api";
import { LedgerTable } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";

/** The trial balance with its proof. Only for roles with `accounting:read`: without the data it would claim "balanced". */
export function TrialBalance({ data, withNet = false }: { readonly data: DashboardData; readonly withNet?: boolean }) {
  const { trialBalance: balance, currency, scale } = data;
  const show = (minor: string) => formatAmount(minor, scale);
  const names = new Map(data.accounts.map((account) => [account.id, `${account.code} ${account.name}`]));
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Trial balance</h2>
        {balance.isBalanced ? (
          <StateMark state="posted">Balanced at {show(balance.totalDebits)}</StateMark>
        ) : (
          <StateMark state="stopped">Does not balance</StateMark>
        )}
      </div>
      <LedgerTable
        label="Trial balance"
        rows={balance.accounts}
        rowKey={(row) => row.accountId}
        empty="Nothing is posted yet."
        columns={[
          { head: "Account", cell: (row) => names.get(row.accountId) ?? row.accountId, total: "Total" },
          { head: `Debit, ${currency}`, num: true, cell: (row) => show(row.debitTotal), total: show(balance.totalDebits) },
          { head: `Credit, ${currency}`, num: true, cell: (row) => show(row.creditTotal), total: show(balance.totalCredits) },
          ...(withNet
            ? [
                {
                  head: `Debit less credit, ${currency}`,
                  num: true,
                  cell: (row: (typeof balance.accounts)[number]) => show(row.netDebitMinusCredit),
                  total: show((BigInt(balance.totalDebits) - BigInt(balance.totalCredits)).toString()),
                },
              ]
            : []),
        ]}
      />
    </section>
  );
}
