import { formatMinorUnits } from "@ozeno/zenui";
import { useEffect, useState } from "react";
import { ApiError, fetchBrief, type BriefDto } from "../api";
import { localToday } from "../dates";
import { errorText, UNREACHABLE } from "../errors";
import { mayOpen, WORKSPACES, type WorkspaceId } from "../Menu";
import { Notice } from "../ui/Notice";
import { StateMark } from "../ui/StateMark";
import { briefTitle, Figures, Findings } from "./Brief";
import type { ScreenProps } from "./shared";

type TodayProps = ScreenProps & { readonly open: (id: WorkspaceId) => void };

/** The date is the only thing this page sends, so a refused field means the device's clock is wrong. */
export const loadError = (err: unknown): string =>
  err instanceof ApiError && err.fields["today"] !== undefined ? "The date on this device is more than a day off. Correct its clock and load the page again." : errorText(err, UNREACHABLE);

/** Loads the brief again whenever the company's data was loaded again, so the two never disagree for long. */
export function Today(props: TodayProps) {
  const [brief, setBrief] = useState<BriefDto | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    fetchBrief(localToday()).then(
      (loaded) => {
        if (current) {
          setBrief(loaded);
          setFailed(null);
        }
      },
      (err: unknown) => {
        if (current) {
          // Old figures without a date on them would be taken for today's.
          setBrief(null);
          setFailed(loadError(err));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [props.data]);

  return <TodayPage {...props} brief={brief} failed={failed} />;
}

export function TodayPage({ data, can, open, brief, failed }: TodayProps & { readonly brief: BriefDto | null; readonly failed: string | null }) {
  const pageName = (id: WorkspaceId) => WORKSPACES.find((page) => page.id === id && mayOpen(page, can))?.label;
  const { trialBalance: balance, currency, scale } = data;
  return (
    <>
      <h1 className="oz-display">{brief === null ? "Today" : briefTitle(brief, can("accounting:read") || can("inventory:read"))}</h1>
      {failed !== null && <Notice state="stopped" title="Today's figures could not be loaded" detail={failed} />}
      {brief === null && failed === null && <p className="oz-muted">Loading today's figures…</p>}
      {brief !== null && <Findings brief={brief} pageName={pageName} onOpen={open} />}
      {can("accounting:read") && (
        <p>
          {balance.isBalanced ? (
            <StateMark state="posted">The ledger balances at {formatMinorUnits(balance.totalDebits, currency, scale)}</StateMark>
          ) : (
            <StateMark state="stopped">The ledger does not balance</StateMark>
          )}
        </p>
      )}
      {brief !== null && <Figures brief={brief} currency={currency} />}
    </>
  );
}
