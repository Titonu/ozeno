import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../api";
import { errorText, FORM_UNCERTAIN } from "../errors";
import { Button } from "./Button";
import { Notice } from "./Notice";

interface FormPageProps<Result> {
  readonly title: string;
  readonly intro?: string;
  /** What the button does, such as "Add contact". */
  readonly action: string;
  readonly danger?: boolean;
  readonly save: () => Promise<Result>;
  /** Runs after `save` with its result. The form closes whatever it does. */
  readonly onSaved: (result: Result) => Promise<void>;
  /** Absent when there is nothing to go back to. */
  readonly onClose?: () => void;
  /** Names the button that leaves without saving, where "Cancel" could be misread. */
  readonly closeLabel?: string;
  /** The fields. `error` gives what the server said about one of them. */
  readonly children: (error: (field: string) => { readonly error?: string }) => ReactNode;
}

/** One form as a whole page. What was typed stays when the server refuses, and the wrong field is marked. */
export function FormPage<Result>({ title, intro, action, danger = false, save, onSaved, onClose, closeLabel = "Cancel", children }: FormPageProps<Result>) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ readonly title: string; readonly fields: Readonly<Record<string, string>> } | null>(null);
  const top = useRef<HTMLDivElement>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setRefusal(null);
    let result: Result;
    try {
      result = await save();
    } catch (err) {
      setRefusal({ title: errorText(err, FORM_UNCERTAIN), fields: err instanceof ApiError ? err.fields : {} });
      setBusy(false);
      top.current?.scrollIntoView({ block: "nearest" });
      return;
    }
    await onSaved(result);
    onClose?.();
    // What was saved is said at the top of the page.
    window.scrollTo(0, 0);
  };

  return (
    <>
      <div ref={top}>
        <h1 className="oz-title">{title}</h1>
        {intro !== undefined && <p className="oz-muted">{intro}</p>}
      </div>
      {refusal !== null && <Notice state="stopped" title={refusal.title} />}
      <form className="oz-form" onSubmit={(event) => void submit(event)}>
        {children((field) => {
          const error = refusal?.fields[field];
          return error === undefined ? {} : { error };
        })}
        <div className="oz-actions">
          <Button type="submit" kind={danger ? "danger" : "main"} disabled={busy}>
            {busy ? "Saving…" : action}
          </Button>
          {onClose !== undefined && (
            <Button disabled={busy} onClick={onClose}>
              {closeLabel}
            </Button>
          )}
        </div>
      </form>
    </>
  );
}
