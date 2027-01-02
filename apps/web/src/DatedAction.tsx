import { useState, type FormEvent, type ReactNode } from "react";
import { localToday } from "./dates";
import { Button } from "./ui/Button";

export interface Dated {
  /** What happens, such as "Post invoice". */
  readonly label: string;
  /** Which record, for screen readers: rows share the same label. */
  readonly about: string;
  readonly dateLabel: string;
  readonly onConfirm: (date: string) => void;
}

/**
 * Posting actions that ask for their date first, with today filled in. A page has one such question at a
 * time: `button` asks it, and `form` is where the page shows it, outside any table. `about` must tell two
 * rows apart, because a question about another record starts again with today's date.
 */
export function useDated(busy: boolean): { readonly button: (dated: Dated, kind?: "plain" | "link") => ReactNode; readonly form: ReactNode; readonly drop: () => void } {
  const [asked, setAsked] = useState<{ readonly dated: Dated; readonly from: HTMLElement } | null>(null);

  const button = (dated: Dated, kind: "plain" | "link" = "plain") => (
    <Button kind={kind} disabled={busy} aria-label={`${dated.label}: ${dated.about}`} onClick={(event) => setAsked({ dated, from: event.currentTarget })}>
      {dated.label}
    </Button>
  );
  const form =
    asked === null ? null : (
      <DateForm
        key={`${asked.dated.label}|${asked.dated.about}`}
        dated={asked.dated}
        busy={busy}
        onDone={(date) => {
          setAsked(null);
          if (date === null) {
            // The button may be gone by now, when the record changed meanwhile.
            if (asked.from.isConnected) {
              asked.from.focus();
            }
          } else {
            asked.dated.onConfirm(date);
          }
        }}
      />
    );
  /** Takes the question back, when the page moves on to something else. */
  const drop = () => setAsked(null);
  return { button, form, drop };
}

function DateForm({ dated, busy, onDone }: { readonly dated: Dated; readonly busy: boolean; readonly onDone: (date: string | null) => void }) {
  const [date, setDate] = useState(localToday);
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    onDone(date);
  };
  return (
    <form className="oz-ask" aria-label={`${dated.label}: ${dated.about}`} onSubmit={confirm} onKeyDown={(event) => event.key === "Escape" && onDone(null)}>
      <strong>{dated.about}</strong>
      <label className="oz-inline-field">
        {dated.dateLabel}
        <input type="date" required autoFocus value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <Button type="submit" kind="main" disabled={busy}>
        {dated.label}
      </Button>
      <Button onClick={() => onDone(null)}>Cancel</Button>
    </form>
  );
}
