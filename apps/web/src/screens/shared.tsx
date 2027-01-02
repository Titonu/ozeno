import { Field } from "../ui/Field";
import type { DashboardData } from "../api";
import type { RecordKind, RecordTarget } from "../records";

export interface ScreenProps {
  readonly data: DashboardData;
  readonly can: (permission: string) => boolean;
  readonly busy: boolean;
  /** Runs an action, reloads the data, then shows `done`. `posts` adds the Posted seal to that message. */
  readonly run: (done: string, action: () => Promise<unknown>, posts?: boolean) => void;
  /** Reloads the data after a form was saved, then shows `done`. `posts` as in `run`. */
  readonly onSaved: (done: string, posts?: boolean) => Promise<void>;
  /** Opens a record on its own page, also from another page, and moves the focus to its heading. */
  readonly openRecord: (kind: RecordKind, id: string) => void;
  /** Whether this person may open the page that kind of record is on. A link is offered only then. */
  readonly mayOpenRecord: (kind: RecordKind) => boolean;
  /** The record this screen was opened for, if any. */
  readonly target?: RecordTarget;
}

export interface Message {
  readonly state?: "posted" | "stopped" | "attention";
  readonly title: string;
  readonly detail?: string;
}

/** A moment in the reader's own time zone, such as "2 Jan 2027, 09:14". */
export function moment(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

export const activeWord = (isActive: boolean): string => (isActive ? "Active" : "Inactive");

/** Records are never deleted, only made inactive. */
export function ActiveField({ help, error, value, onChange }: { readonly help: string; readonly error?: string; readonly value: boolean; readonly onChange: (next: boolean) => void }) {
  return (
    <Field label="Status" help={help} {...(error === undefined ? {} : { error })}>
      {(control) => (
        <select {...control} value={String(value)} onChange={(e) => onChange(e.target.value === "true")}>
          <option value="true">{activeWord(true)}</option>
          <option value="false">{activeWord(false)}</option>
        </select>
      )}
    </Field>
  );
}

/** Only what the person changed, so a form never undoes what someone else saved meanwhile. Null for nothing. */
export function changedFields<T extends object>(before: T, after: T): Partial<T> | null {
  const changed = (Object.keys(after) as (keyof T)[]).filter((key) => before[key] !== after[key]);
  return changed.length === 0 ? null : (Object.fromEntries(changed.map((key) => [key, after[key]])) as Partial<T>);
}
