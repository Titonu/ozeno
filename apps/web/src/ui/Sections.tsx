/** What the sections of a page that loads its own rows share (specs/page-loading.spec.md §4). */
import type { ReactNode } from "react";
import { errorText, UNREACHABLE } from "../errors";
import type { ListState } from "../loading";
import { Button } from "./Button";
import { Field } from "./Field";
import { Notice } from "./Notice";

export function Failed({ title, error, onRetry }: { readonly title: string; readonly error: unknown; readonly onRetry: () => void }) {
  return (
    <>
      <Notice state="stopped" title={title} detail={errorText(error, UNREACHABLE)} />
      <div className="oz-actions">
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </>
  );
}

/** Under and around a long list: loading, what failed, and "Show more". */
export function ListRows<Row, Query, Total>({
  state,
  failedTitle,
  moreTitle,
  onMore,
  onRetry,
  children,
}: {
  readonly state: ListState<Row, Query, Total>;
  readonly failedTitle: string;
  readonly moreTitle: string;
  readonly onMore: () => void;
  readonly onRetry: () => void;
  /** The table, shown once an answer has arrived. */
  readonly children: ReactNode;
}) {
  const { loaded, loading, loadingMore, hasMore, failed } = state;
  return (
    <>
      {loaded && children}
      {!loaded && failed === undefined && <p className="oz-muted">Loading…</p>}
      {failed !== undefined && <Failed title={failed.during === "more" ? moreTitle : failedTitle} error={failed.error} onRetry={onRetry} />}
      {hasMore && failed === undefined && (
        <div className="oz-actions">
          <Button disabled={loading || loadingMore} onClick={onMore}>
            {loadingMore ? "Loading…" : "Show more"}
          </Button>
        </div>
      )}
    </>
  );
}

/** What a list is asked for from its search field. An empty field is not sent. */
export function searchQuery(search: string): { readonly search?: string } {
  const typed = search.trim();
  return typed === "" ? {} : { search: typed };
}

/** Whether the rows shown answer a search or a choice, so that "none" means "none match". */
export const isNarrowed = (query: object | undefined): boolean => query !== undefined && Object.keys(query).length > 0;

export function SearchField({ label, value, onChange }: { readonly label: string; readonly value: string; readonly onChange: (next: string) => void }) {
  return <Field label={label}>{(control) => <input {...control} type="search" maxLength={200} value={value} onChange={(e) => onChange(e.target.value)} />}</Field>;
}

/** In place of a form that needs a short list which is too long to be sent. */
export function CannotList({ title, what, onClose }: { readonly title: string; readonly what: string; readonly onClose: () => void }) {
  return (
    <>
      <h1 className="oz-title">{title}</h1>
      <p className="oz-muted">There are more than 2,000 {what}, so they cannot be listed here, and this cannot be saved on this page.</p>
      <div className="oz-actions">
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </>
  );
}
