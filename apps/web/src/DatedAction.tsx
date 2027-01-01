import { useState, type FormEvent } from "react";
import { localToday } from "./dates";
import { Button } from "./ui/Button";

interface DatedActionProps {
  /** What happens, such as "Post invoice". */
  readonly label: string;
  /** Which record, for screen readers: rows share the same label. */
  readonly about: string;
  readonly dateLabel: string;
  readonly busy: boolean;
  readonly onConfirm: (date: string) => void;
}

/** A posting action that asks for its date first, with today filled in. */
export function DatedAction({ label, about, dateLabel, busy, onConfirm }: DatedActionProps) {
  const [date, setDate] = useState<string | null>(null);

  if (date === null) {
    return (
      <Button disabled={busy} aria-label={`${label}: ${about}`} onClick={() => setDate(localToday())}>
        {label}
      </Button>
    );
  }
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    setDate(null);
    onConfirm(date);
  };
  return (
    <form className="oz-actions" aria-label={`${label}: ${about}`} onSubmit={confirm}>
      <label className="oz-inline-field">
        {dateLabel}
        <input type="date" required autoFocus value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <Button type="submit" kind="main" disabled={busy}>
        {label}
      </Button>
      <Button onClick={() => setDate(null)}>Cancel</Button>
    </form>
  );
}
