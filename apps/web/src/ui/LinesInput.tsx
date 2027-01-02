import { useId, type ReactNode } from "react";
import type { Option } from "../choices";
import { Button } from "./Button";

export type Line = Readonly<Record<string, string>>;

export interface LineColumn {
  readonly key: string;
  readonly head: string;
  /** Figures, aligned right. */
  readonly num?: boolean;
  readonly optional?: boolean;
  /** Chosen from a list instead of typed. */
  readonly options?: readonly Option[];
  readonly maxLength?: number;
}

interface LinesInputProps {
  readonly label: string;
  readonly columns: readonly LineColumn[];
  readonly lines: readonly Line[];
  readonly onChange: (next: readonly Line[]) => void;
  readonly newLine: () => Line;
  readonly min?: number;
  /** What the server or the form said about one cell, by "lines.0.quantity". */
  readonly error: (field: string) => { readonly error?: string };
  /** A last column worked out from the line, such as its amount. */
  readonly result?: { readonly head: string; readonly of: (line: Line) => string };
  /** Rows under the lines: a name and a figure. */
  readonly totals: readonly (readonly [name: string, figure: ReactNode])[];
}

/** The lines of one document, typed in a table. */
export function LinesInput({ label, columns, lines, onChange, newLine, min = 1, error, result, totals }: LinesInputProps) {
  const id = useId();
  const set = (index: number, key: string, value: string) => onChange(lines.map((line, at) => (at === index ? { ...line, [key]: value } : line)));
  return (
    <section>
      <h2 className="oz-section">{label}</h2>
      <div className="oz-sheet" role="region" aria-label={label}>
        <table className="oz-table oz-lines tabular-nums">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.key} scope="col" className={column.num === true ? "oz-num" : undefined}>
                  {column.head}
                </th>
              ))}
              {result !== undefined && (
                <th scope="col" className="oz-num">
                  {result.head}
                </th>
              )}
              <th scope="col">
                <span className="oz-sr">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={line["key"] ?? index}>
                {columns.map((column) => {
                  const wrong = error(`lines.${index}.${column.key}`).error;
                  const note = `${id}-${index}-${column.key}`;
                  const control = {
                    "aria-label": `${column.head}, line ${index + 1}`,
                    "aria-invalid": wrong === undefined ? undefined : (true as const),
                    "aria-describedby": wrong === undefined ? undefined : note,
                    required: column.optional !== true,
                    value: line[column.key] ?? "",
                  };
                  return (
                    <td key={column.key} className={[column.num === true ? "oz-num" : "oz-text", ...(wrong === undefined ? [] : ["oz-cell-error"])].join(" ")}>
                      {column.options === undefined ? (
                        <input {...control} {...(column.num === true ? { inputMode: "decimal" as const } : {})} autoComplete="off" maxLength={column.maxLength ?? 40} onChange={(e) => set(index, column.key, e.target.value)} />
                      ) : (
                        <select {...control} onChange={(e) => set(index, column.key, e.target.value)}>
                          <option value="" disabled={column.optional !== true}>
                            {column.optional === true ? "None" : "Choose"}
                          </option>
                          {column.options.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      )}
                      {wrong !== undefined && <small id={note}>{wrong}</small>}
                    </td>
                  );
                })}
                {result !== undefined && <td className="oz-num">{result.of(line)}</td>}
                <td>
                  <Button kind="link" aria-label={`Remove line ${index + 1}`} disabled={lines.length <= min} onClick={() => onChange(lines.filter((_, at) => at !== index))}>
                    Remove
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="oz-lines-foot">
        <Button disabled={lines.length >= 200} onClick={() => onChange([...lines, newLine()])}>
          Add line
        </Button>
        <dl className="oz-totals tabular-nums" aria-live="polite">
          {totals.map(([name, figure]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{figure}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
