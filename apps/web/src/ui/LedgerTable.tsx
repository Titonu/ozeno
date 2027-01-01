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
}

/** Figures right, state first, totals under an ink line. Scrolls inside its own frame. */
export function LedgerTable<Row>({ label, columns, rows, rowKey, mark, empty }: LedgerTableProps<Row>) {
  const align = (column: Column<Row>) => (column.num === true ? "oz-num" : column.wrap === true ? "oz-wrap" : undefined);
  const hasTotals = rows.length > 0 && columns.some((column) => column.total !== undefined);
  return (
    <div className="oz-sheet" role="region" aria-label={label} tabIndex={0}>
      <table className="oz-table tabular-nums">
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
                  <td key={column.head} className={align(column)}>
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
                <td key={column.head} className={align(column)}>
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
