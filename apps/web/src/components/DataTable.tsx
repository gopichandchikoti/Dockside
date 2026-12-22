import type { ReactNode } from 'react';
export interface Column<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
}
/** Rows stack on phones (see .table--stack). Explicit roles keep it a table for screen readers when they do. */
export function DataTable<T extends { id: string | number }>({
  rows,
  columns,
  caption,
}: {
  rows: T[];
  columns: Column<T>[];
  caption: string;
}) {
  return (
    <div className="table-wrap" role="region" aria-label={caption} tabIndex={0}>
      <table className="table table--stack" role="table">
        <caption className="sr-only">{caption}</caption>
        <thead role="rowgroup">
          <tr role="row">
            {columns.map((col) => (
              <th scope="col" role="columnheader" key={col.key}>
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((row) => (
            <tr role="row" key={row.id}>
              {columns.map((col) => (
                <td role="cell" key={col.key} data-key={col.key} data-label={col.label}>
                  {col.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
