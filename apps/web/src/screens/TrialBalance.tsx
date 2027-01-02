import { formatAmount } from "@ozeno/zenui";
import type { AccountDto, TrialBalanceDto } from "../api";
import { Facts } from "../ui/Facts";
import { LedgerTable } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";

interface TrialBalanceData {
  readonly trialBalance: TrialBalanceDto;
  readonly currency: string;
  readonly scale: number;
  /** Absent when there are too many to list. Only the totals are shown then. */
  readonly accounts?: readonly AccountDto[] | undefined;
}

/** The trial balance with its proof. Only for roles with `accounting:read`: without the data it would claim "balanced". */
export function TrialBalance({ data, withNet = false }: { readonly data: TrialBalanceData; readonly withNet?: boolean }) {
  const { trialBalance: balance, currency, scale } = data;
  const show = (minor: string) => formatAmount(minor, scale);
  const names = new Map(data.accounts?.map((account) => [account.id, `${account.code} ${account.name}`]));
  const net = () => show((BigInt(balance.totalDebits) - BigInt(balance.totalCredits)).toString());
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
      {data.accounts === undefined ? (
        <>
          <p className="oz-muted">There are more than 2,000 accounts, so they cannot be listed here. These are the totals.</p>
          <Facts
            facts={[
              [`Debit, ${currency}`, show(balance.totalDebits)],
              [`Credit, ${currency}`, show(balance.totalCredits)],
              ...(withNet ? [[`Debit less credit, ${currency}`, net()] as const] : []),
            ]}
          />
        </>
      ) : (
        <LedgerTable
          label="Trial balance"
          rows={balance.accounts}
          rowKey={(row) => row.accountId}
          empty="Nothing is posted yet."
          columns={[
            { head: "Account", cell: (row) => names.get(row.accountId) ?? "Unknown account", total: "Total" },
            { head: `Debit, ${currency}`, num: true, cell: (row) => show(row.debitTotal), total: show(balance.totalDebits) },
            { head: `Credit, ${currency}`, num: true, cell: (row) => show(row.creditTotal), total: show(balance.totalCredits) },
            ...(withNet
              ? [
                  {
                    head: `Debit less credit, ${currency}`,
                    num: true,
                    cell: (row: (typeof balance.accounts)[number]) => show(row.netDebitMinusCredit),
                    total: net(),
                  },
                ]
              : []),
          ]}
        />
      )}
    </section>
  );
}
