import type { Option } from "../choices";
import { Field } from "./Field";

interface InputProps {
  readonly label: string;
  readonly help?: string;
  readonly error?: string;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly optional?: boolean;
  readonly autoFocus?: boolean;
}

const naming = ({ label, help, error, optional = false }: InputProps) => ({
  label: optional ? `${label} (optional)` : label,
  ...(help === undefined ? {} : { help }),
  ...(error === undefined ? {} : { error }),
});

export function TextInput({ maxLength, ...props }: InputProps & { readonly maxLength: number }) {
  return (
    <Field {...naming(props)}>
      {(control) => <input {...control} required={props.optional !== true} autoFocus={props.autoFocus} maxLength={maxLength} value={props.value} onChange={(e) => props.onChange(e.target.value)} />}
    </Field>
  );
}

/** Typed as text: a browser's number field would change what was typed. */
export function NumberInput(props: InputProps) {
  return (
    <Field {...naming(props)}>
      {(control) => <input {...control} className="tabular-nums" inputMode="decimal" autoComplete="off" required={props.optional !== true} autoFocus={props.autoFocus} maxLength={40} value={props.value} onChange={(e) => props.onChange(e.target.value)} />}
    </Field>
  );
}

export function DateInput(props: InputProps) {
  return (
    <Field {...naming(props)}>
      {(control) => <input {...control} type="date" required={props.optional !== true} value={props.value} onChange={(e) => props.onChange(e.target.value)} />}
    </Field>
  );
}

export function SelectInput({ options, choose, ...props }: InputProps & { readonly options: readonly Option[]; /** Shown until one is chosen. */ readonly choose: string }) {
  return (
    <Field {...naming(props)}>
      {(control) => (
        <select {...control} required={props.optional !== true} autoFocus={props.autoFocus} value={props.value} onChange={(e) => props.onChange(e.target.value)}>
          <option value="" disabled={props.optional !== true}>
            {choose}
          </option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
