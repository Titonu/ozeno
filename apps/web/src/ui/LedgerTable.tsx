import type { ReactNode } from "react";
import { StateMark, type State } from "./StateMark";

export interface Column<Row> {
  readonly head: string;
  /** Right-aligned figures. */
  readonly num?: boolean;
  /** Long text that breaks over lines instead of widening the table. */
  readonly wrap?: boolean;
  readonly cell: (row: Row) => ReactNode;
  readonly total?: ReactNode;
}

interface LedgerTableProps<Row> {
  /** Names the table for screen readers. */
  readonly label: string;
  readonly columns: readonly Column<Row>[];
  readonly rows: readonly Row[];
  readonly rowKey: (row: Row) => string;
  /** The state of a row, always shown in the first column. */
  readonly mark?: (row: Row) => State | null;
  /** Shown in place of the rows when there are none. */
  readonly empty: string;
  /**
   * On a phone each row becomes a block with every column on a line of its own, so nothing is off the screen.
   * `figures`: the first column names the block. `rows`: every column carries its heading.
   * `fit`: the table stays a table, and its text breaks over lines so that it fits the screen.
   */
  readonly stack?: "figures" | "rows" | "fit";
}

/** Figures right, state first, totals under an ink line. Scrolls inside its own frame, unless it stacks on a phone. */
export function LedgerTable<Row>({ label, columns, rows, rowKey, mark, empty, stack }: LedgerTableProps<Row>) {
  const align = (column: Column<Row>) => (column.num === true ? "oz-num" : column.wrap === true ? "oz-wrap" : undefined);
  const hasTotals = rows.length > 0 && columns.some((column) => column.total !== undefined);
  return (
    <div className="oz-sheet" role="region" aria-label={label} tabIndex={0}>
      <table className={stack === undefined ? "oz-table tabular-nums" : stack === "fit" ? "oz-table oz-table--fit tabular-nums" : `oz-table oz-table--stack oz-table--${stack} tabular-nums`}>
        <thead>
          <tr>
            {mark !== undefined && (
              <th scope="col" className="oz-cellmark">
                <span className="oz-sr">State</span>
              </th>
            )}
            {columns.map((column) => (
              <th key={column.head} scope="col" className={align(column)}>
                {column.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td className="oz-muted" colSpan={columns.length + (mark === undefined ? 0 : 1)}>
                {empty}
              </td>
            </tr>
          )}
          {rows.map((row) => {
            const state = mark?.(row) ?? null;
            return (
              <tr key={rowKey(row)}>
                {mark !== undefined && <td className="oz-cellmark">{state !== null && <StateMark state={state} compact />}</td>}
                {columns.map((column) => (
                  <td key={column.head} className={align(column)} {...(stack === undefined || stack === "fit" ? {} : { "data-label": column.head })}>
                    {column.cell(row)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
        {hasTotals && (
          <tfoot>
            <tr>
              {mark !== undefined && <td />}
              {columns.map((column) => (
                <td key={column.head} className={align(column)} {...(stack === undefined || stack === "fit" ? {} : { "data-label": column.head })}>
                  {column.total}
                </td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
