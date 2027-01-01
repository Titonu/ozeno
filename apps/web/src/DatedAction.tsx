import { useState, type FormEvent } from "react";
import { localToday } from "./dates";

interface DatedActionProps {
  /** The button that opens the form. */
  readonly label: string;
  readonly dateLabel: string;
  readonly busy: boolean;
  readonly onConfirm: (date: string) => void;
}

/** A posting action that asks for its date first, with today filled in. */
export function DatedAction({ label, dateLabel, busy, onConfirm }: DatedActionProps) {
  const [date, setDate] = useState<string | null>(null);

  if (date === null) {
    return (
      <button type="button" className="oz-btn oz-btn-truth" disabled={busy} onClick={() => setDate(localToday())}>
        {label}
      </button>
    );
  }
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    setDate(null);
    onConfirm(date);
  };
  return (
    <form className="oz-actions" onSubmit={confirm}>
      <label>
        {dateLabel}{" "}
        <input type="date" required autoFocus value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <button type="submit" className="oz-btn oz-btn-truth" disabled={busy}>
        {label}
      </button>
      <button type="button" className="oz-btn" onClick={() => setDate(null)}>
        Cancel
      </button>
    </form>
  );
}
