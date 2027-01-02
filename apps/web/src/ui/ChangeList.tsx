import type { ReactNode } from "react";

export interface ChangedRecord {
  readonly name: string;
  readonly fields: readonly { readonly key: string; readonly name: string; readonly before: ReactNode; readonly after: ReactNode; /** Nothing was there before, so a phone leaves the line out. */ readonly created?: boolean }[];
  readonly note?: string;
}

/**
 * Every changed field on a line of its own, with the value before and after in the same row. On a phone each
 * field is a block, and the cells carry the words of their columns (specs/phone.spec.md §3).
 */
export function ChangeList({ label, before, after, records }: { readonly label: string; readonly before: string; readonly after: string; readonly records: readonly ChangedRecord[] }) {
  return (
    <div className="oz-sheet" role="region" aria-label={label} tabIndex={0}>
      <table className="oz-changes tabular-nums">
        <thead>
          <tr>
            <th scope="col">
              <span className="oz-sr">Change</span>
            </th>
            <th scope="col" className="oz-num">
              {before}
            </th>
            <th scope="col" className="oz-num">
              {after}
            </th>
          </tr>
        </thead>
        {records.map((record, index) => (
          // The list never changes in place, and two records can have the same name.
          <tbody key={index}>
            <tr>
              <th colSpan={3} scope="rowgroup">
                {record.name}
              </th>
            </tr>
            {record.fields.map((field) => (
              <tr key={field.key}>
                <td>{field.name}</td>
                <td className={field.created === true ? "oz-num oz-muted oz-none" : "oz-num oz-muted"} data-label={before}>
                  {field.before}
                </td>
                <td className="oz-num" data-label={after}>
                  {field.after}
                </td>
              </tr>
            ))}
            {record.note !== undefined && (
              <tr>
                <td colSpan={3} className="oz-muted">
                  {record.note}
                </td>
              </tr>
            )}
          </tbody>
        ))}
      </table>
    </div>
  );
}
