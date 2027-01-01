import { useId, type ReactNode } from "react";

interface ControlProps {
  readonly id: string;
  readonly "aria-describedby": string | undefined;
  readonly "aria-invalid": true | undefined;
}

/** A visible label above its control, with one line of help or one error below it. */
export function Field({ label, help, error, children }: { readonly label: string; readonly help?: string; readonly error?: string; readonly children: (control: ControlProps) => ReactNode }) {
  const id = useId();
  const note = error ?? help;
  return (
    <div className={error === undefined ? "oz-field" : "oz-field oz-field--error"}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        "aria-describedby": note === undefined ? undefined : `${id}-note`,
        "aria-invalid": error === undefined ? undefined : true,
      })}
      {note !== undefined && <small id={`${id}-note`}>{note}</small>}
    </div>
  );
}
