import { useId, type ReactNode } from "react";
import type { Option } from "../choices";
import { Button } from "./Button";
import { SearchBox } from "./SearchInput";

export type Line = Readonly<Record<string, string>>;

export interface LineColumn {
  readonly key: string;
  readonly head: string;
  /** Figures, aligned right. */
  readonly num?: boolean;
  readonly optional?: boolean;
  /** Chosen from a list instead of typed. */
  readonly options?: readonly Option[];
  /** Chosen by typing part of its name. The line keeps the id under `key`, and the name under `labelKey(key)`. */
  readonly search?: (text: string) => Promise<readonly Option[]>;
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

/** Where a line keeps the name of what was chosen by typing, so that the field can show it. */
export const labelKey = (key: string): string => `${key}Label`;

/** The lines of one document, typed in a table. */
export function LinesInput({ label, columns, lines, onChange, newLine, min = 1, error, result, totals }: LinesInputProps) {
  const id = useId();
  const patch = (index: number, changes: Line) => onChange(lines.map((line, at) => (at === index ? { ...line, ...changes } : line)));
  const set = (index: number, key: string, value: string) => patch(index, { [key]: value });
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
                  const named = {
                    "aria-label": `${column.head}, line ${index + 1}`,
                    "aria-invalid": wrong === undefined ? undefined : (true as const),
                    "aria-describedby": wrong === undefined ? undefined : note,
                    required: column.optional !== true,
                  };
                  const chosen = line[column.key] ?? "";
                  const control = { ...named, value: chosen };
                  return (
                    <td key={column.key} className={[column.num === true ? "oz-num" : "oz-text", ...(wrong === undefined ? [] : ["oz-cell-error"])].join(" ")}>
                      {column.search !== undefined ? (
                        <SearchBox
                          label={named["aria-label"]}
                          value={chosen === "" ? null : { value: chosen, label: line[labelKey(column.key)] ?? "" }}
                          onChange={(next) => patch(index, { [column.key]: next?.value ?? "", [labelKey(column.key)]: next?.label ?? "" })}
                          search={column.search}
                          control={named}
                        />
                      ) : column.options === undefined ? (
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
