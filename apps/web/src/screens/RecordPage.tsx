import type { ReactNode } from "react";
import type { DocumentKind } from "../status";
import { statusOf } from "../status";
import { Button } from "../ui/Button";
import { Facts } from "../ui/Facts";
import { StateMark } from "../ui/StateMark";

/** The seal only when the ledger holds it. Any other status is a plain word. */
export function DocumentStatus({ kind, status }: { readonly kind: DocumentKind; readonly status: string }) {
  const shown = statusOf(kind, status);
  return shown.posted ? <StateMark state="posted">{shown.word}</StateMark> : <strong>{shown.word}</strong>;
}

interface RecordPageProps {
  readonly title: string;
  /** Where the back button leads, such as "sales". */
  readonly from: string;
  readonly facts: Parameters<typeof Facts>[0]["facts"];
  /** What can be done with the record now. */
  readonly actions?: ReactNode;
  /** A question an action asks before it runs, such as its date. */
  readonly asking?: ReactNode;
  /** Where the record stands: the steps under the title. */
  readonly strip?: ReactNode;
  /** What happened to the record: beside it on a wide screen, under it otherwise. */
  readonly trail?: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** One document as a whole page. */
export function RecordPage({ title, from, facts, actions, asking, strip, trail, onClose, children }: RecordPageProps) {
  return (
    <>
      <div>
        <Button onClick={onClose}>Back to {from}</Button>
      </div>
      <div className="oz-section-head">
        <h1 className="oz-title">{title}</h1>
        <div className="oz-actions oz-actions--wrap">{actions}</div>
      </div>
      {asking}
      {strip}
      {trail === undefined ? (
        <>
          <Facts facts={facts} />
          {children}
        </>
      ) : (
        <div className="oz-record">
          <div className="oz-record-main">
            <Facts facts={facts} />
            {children}
          </div>
          {trail}
        </div>
      )}
    </>
  );
}
