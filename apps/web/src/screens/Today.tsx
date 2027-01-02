import { formatMinorUnits } from "@ozeno/zenui";
import { ApiError, fetchBrief, fetchTrialBalance, type BriefDto, type TrialBalanceDto } from "../api";
import { localToday } from "../dates";
import { errorText, UNREACHABLE } from "../errors";
import type { Loaded } from "../loading";
import { mayOpen, WORKSPACES, type WorkspaceId } from "../Menu";
import { useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { StateMark } from "../ui/StateMark";
import { briefTitle, Figures, Findings } from "./Brief";
import type { MovedProps } from "./shared";

type TodayProps = MovedProps & { readonly open: (id: WorkspaceId) => void };

/** The date is the only thing this page sends, so a refused field means the device's clock is wrong. */
export const loadError = (err: unknown): string =>
  err instanceof ApiError && err.fields["today"] !== undefined ? "The date on this device is more than a day off. Correct its clock and load the page again." : errorText(err, UNREACHABLE);

/** The brief and the ledger check are two sections: each loads, fails and tries again on its own. */
export function Today(props: TodayProps) {
  // A failed reload drops the old figures: without a date on them they would be taken for today's.
  const brief = useLoaded(() => fetchBrief(localToday()), [], props.version);
  const ledger = props.can("accounting:read");
  const balance = useLoaded(() => (ledger ? fetchTrialBalance() : Promise.resolve(null)), [ledger], props.version);

  return <TodayPage {...props} brief={brief.state} balance={balance.state} onRetryBrief={brief.reload} onRetryBalance={balance.reload} />;
}

interface TodayPageProps extends Pick<TodayProps, "workspace" | "can" | "open"> {
  readonly brief: Loaded<BriefDto>;
  /** Null for a role that may not read accounting. */
  readonly balance: Loaded<TrialBalanceDto | null>;
  readonly onRetryBrief: () => void;
  readonly onRetryBalance: () => void;
}

function Failed({ title, detail, onRetry }: { readonly title: string; readonly detail: string; readonly onRetry: () => void }) {
  return (
    <>
      <Notice state="stopped" title={title} detail={detail} />
      <div className="oz-actions">
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </>
  );
}

export function TodayPage({ workspace, can, open, brief: loadedBrief, balance, onRetryBrief, onRetryBalance }: TodayPageProps) {
  const pageName = (id: WorkspaceId) => WORKSPACES.find((page) => page.id === id && mayOpen(page, can))?.label;
  const { currency, scale } = workspace;
  const brief = loadedBrief.status === "ready" ? loadedBrief.value : null;
  return (
    <>
      <h1 className="oz-display">{brief === null ? "Today" : briefTitle(brief, can("accounting:read") || can("inventory:read"))}</h1>
      {loadedBrief.status === "failed" && <Failed title="Today's figures could not be loaded" detail={loadError(loadedBrief.error)} onRetry={onRetryBrief} />}
      {loadedBrief.status === "loading" && <p className="oz-muted">Loading today's figures…</p>}
      {brief !== null && <Findings brief={brief} pageName={pageName} onOpen={open} />}
      {can("accounting:read") &&
        (balance.status === "failed" ? (
          <Failed title="The trial balance could not be loaded" detail={errorText(balance.error, UNREACHABLE)} onRetry={onRetryBalance} />
        ) : balance.status === "loading" || balance.value === null ? (
          <p className="oz-muted">Loading…</p>
        ) : (
          <p>
            {balance.value.isBalanced ? (
              <StateMark state="posted">The ledger balances at {formatMinorUnits(balance.value.totalDebits, currency, scale)}</StateMark>
            ) : (
              <StateMark state="stopped">The ledger does not balance</StateMark>
            )}
          </p>
        ))}
      {brief !== null && <Figures brief={brief} currency={currency} />}
    </>
  );
}
