/** A record that its page loads by itself (specs/page-loading.spec.md §4). */
import { useEffect, type ReactNode } from "react";
import { ApiError } from "../api";
import type { Loaded } from "../loading";
import { useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { Failed } from "../ui/Sections";

interface RecordViewProps<T> {
  /** The page the record is on, such as "Sales". */
  readonly page: string;
  readonly onClose: () => void;
  readonly children: (record: T) => ReactNode;
}

export function LoadedRecord<T>({
  id,
  read,
  version,
  onShown,
  ...view
}: RecordViewProps<T> & {
  readonly id: string;
  readonly read: (id: string) => Promise<T>;
  readonly version: number;
  /** The record has arrived, or is gone: its heading can take the focus. */
  readonly onShown: (() => void) | undefined;
}) {
  const { state, reload } = useLoaded(() => read(id), [id], version);
  useEffect(() => {
    if (state.status !== "loading") {
      onShown?.();
    }
  }, [state.status]);
  return <RecordView {...view} state={state} onRetry={reload} />;
}

/** A record on its way, gone, or on screen. It stays on screen while it is read again after a save. */
export function RecordView<T>({ page, state, onRetry, onClose, children }: RecordViewProps<T> & { readonly state: Loaded<T>; readonly onRetry: () => void }) {
  if (state.status === "ready") {
    return children(state.value);
  }
  const back = (
    <div>
      <Button onClick={onClose}>Back to {page.toLowerCase()}</Button>
    </div>
  );
  if (state.status === "loading") {
    return (
      <>
        {back}
        <p className="oz-muted">Loading…</p>
      </>
    );
  }
  return (
    <>
      {back}
      <h1 className="oz-title">{page}</h1>
      {state.error instanceof ApiError && state.error.status === 404 ? (
        <Notice state="attention" title="This record is no longer available." />
      ) : (
        <Failed title="This record could not be loaded" error={state.error} onRetry={onRetry} />
      )}
    </>
  );
}
