/** A few options side by side, one of them chosen. */
export function Choice<T extends string>({ label, options, value, disabled = false, onChange }: { readonly label: string; readonly options: Readonly<Record<T, string>>; readonly value: T; readonly disabled?: boolean; readonly onChange: (next: T) => void }) {
  return (
    <fieldset className="oz-choice" disabled={disabled}>
      <legend className="oz-sr">{label}</legend>
      {(Object.entries(options) as [T, string][]).map(([option, word]) => (
        <label key={option}>
          <input type="radio" name={label} checked={value === option} onChange={() => onChange(option)} />
          {word}
        </label>
      ))}
    </fieldset>
  );
}
